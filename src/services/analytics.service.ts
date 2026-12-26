import { sql } from "drizzle-orm";
import { exec } from "../repositories/utils";
import { ROLE_MAP } from "../common/constant";

/**
 * Stats & Analytics for admins: who signs up, verifies and goes on to move
 * money, how that changes day to day, week to week and month to month, where
 * the money goes, and who's at risk of leaving.
 *
 * "Moving money" (an event) is any successful wallet entry: a bank deposit, a
 * receive credited to the wallet, a send, a withdrawal or an exchange (counted
 * once). Admin accounts are left out of everything.
 */

const TZ = "Africa/Lagos";
const ADMIN = ROLE_MAP.ADMIN;

type Row = Record<string, any>;
const rows = async (query: ReturnType<typeof sql>): Promise<Row[]> => {
    const result: any = await exec().execute(query);
    return (result.rows ?? result) as Row[];
};
const n = (v: unknown) => Number(v) || 0;
const r1 = (v: number) => Math.round(v * 10) / 10;
const pct = (part: number, whole: number) => (whole > 0 ? r1((part / whole) * 100) : 0);

/** The money events, one row each: who, when, how much (naira), what kind */
export const EVENTS = sql`
    select wt.user_id, wt.created_at,
        -- Volume is in naira: an exchange out of another currency's wallet counts as an event, not volume
        case when coalesce(wt.currency, 'NGN') = 'NGN' then wt.amount::numeric else 0 end as amount,
        case
            when wt.type = 'funding' and wt.transaction_id is null then 'deposit'
            when wt.type = 'funding' then 'receive'
            when wt.type = 'transfer' then 'send'
            when wt.type = 'withdrawal' then 'withdraw'
            else 'exchange'
        end as kind
    from wallet_transactions wt
    join users u on u.id = wt.user_id and u.role <> ${ADMIN}
    where wt.status = 'successful'
      and (
        (wt.type in ('funding', 'transfer', 'withdrawal') and coalesce(wt.currency, 'NGN') = 'NGN')
        or (wt.type = 'exchange' and wt.reference like '%-OUT')
      )
`;

class AnalyticsService {
    /** Signed up → KYC → transacted (once, twice, three times or more), and the side groups */
    async funnel() {
        const [r] = await rows(sql`
            with ev as (${EVENTS}),
            per as (
                select user_id, count(*) as events,
                    count(*) filter (where kind = 'deposit') as deposits,
                    count(*) filter (where kind in ('send', 'receive', 'withdraw')) as moves,
                    count(*) filter (where kind = 'exchange') as exchanges
                from ev group by user_id
            )
            select
                (select count(*) from users where role <> ${ADMIN}) as signed_up,
                (select count(*) from users where role <> ${ADMIN} and tier >= 1) as kyc,
                (select count(*) from per where events >= 1) as transacted,
                (select count(*) from per where events >= 2) as twice,
                (select count(*) from per where events >= 3) as thrice,
                (select count(*) from per where deposits > 0 and moves = 0 and exchanges = 0) as funded_not_transacted,
                (select count(*) from per where exchanges > 0) as exchanged
        `);
        const signedUp = n(r?.signed_up), kyc = n(r?.kyc), transacted = n(r?.transacted);
        return {
            signedUp, kyc, transacted,
            transactedTwice: n(r?.twice), transactedThrice: n(r?.thrice),
            fundedNotTransacted: n(r?.funded_not_transacted), exchanged: n(r?.exchanged),
            kycOfSignedUp: pct(kyc, signedUp),
            transactedOfKyc: pct(transacted, kyc),
            transactedOfSignedUp: pct(transacted, signedUp),
            repeatRate: pct(n(r?.twice), transacted),
        };
    }

    /** This day, week and month against the one before: sign-ups, verifications, events, volume, active users */
    async comparisons() {
        const period = async (unit: "day" | "week" | "month") => {
            const [r] = await rows(sql`
                with b as (
                    select date_trunc(${unit}, now() at time zone ${TZ}) as cur_start,
                           date_trunc(${unit}, now() at time zone ${TZ}) - ${sql.raw(`interval '1 ${unit}'`)} as prev_start
                ),
                ev as (${EVENTS})
                select
                    (select count(*) from users, b where role <> ${ADMIN} and (created_at at time zone ${TZ}) >= b.cur_start) as signups,
                    (select count(*) from users, b where role <> ${ADMIN} and (created_at at time zone ${TZ}) >= b.prev_start and (created_at at time zone ${TZ}) < b.cur_start) as prev_signups,
                    (select count(*) from users, b where role <> ${ADMIN} and identity_verified_at is not null and (identity_verified_at at time zone ${TZ}) >= b.cur_start) as kyc,
                    (select count(*) from users, b where role <> ${ADMIN} and identity_verified_at is not null and (identity_verified_at at time zone ${TZ}) >= b.prev_start and (identity_verified_at at time zone ${TZ}) < b.cur_start) as prev_kyc,
                    (select count(*) from ev, b where (created_at at time zone ${TZ}) >= b.cur_start) as events,
                    (select count(*) from ev, b where (created_at at time zone ${TZ}) >= b.prev_start and (created_at at time zone ${TZ}) < b.cur_start) as prev_events,
                    (select coalesce(sum(amount), 0) from ev, b where (created_at at time zone ${TZ}) >= b.cur_start) as volume,
                    (select coalesce(sum(amount), 0) from ev, b where (created_at at time zone ${TZ}) >= b.prev_start and (created_at at time zone ${TZ}) < b.cur_start) as prev_volume,
                    (select count(distinct user_id) from ev, b where (created_at at time zone ${TZ}) >= b.cur_start) as active,
                    (select count(distinct user_id) from ev, b where (created_at at time zone ${TZ}) >= b.prev_start and (created_at at time zone ${TZ}) < b.cur_start) as prev_active
            `);
            const pair = (cur: string, prev: string) => {
                const c = n(r?.[cur]), p = n(r?.[prev]);
                return { current: c, previous: p, change: p > 0 ? r1(((c - p) / p) * 100) : c > 0 ? null : 0 };
            };
            return {
                signups: pair("signups", "prev_signups"),
                kyc: pair("kyc", "prev_kyc"),
                transactions: pair("events", "prev_events"),
                volumeNgn: pair("volume", "prev_volume"),
                activeUsers: pair("active", "prev_active"),
            };
        };
        const [day, week, month] = await Promise.all([period("day"), period("week"), period("month")]);
        return { day, week, month };
    }

    /** Daily (last 30 days) and monthly (last 12 months) sign-ups, transactions, volume and active users */
    async series() {
        const make = async (unit: "day" | "month", count: number) => rows(sql`
            with slots as (
                select generate_series(
                    date_trunc(${unit}, now() at time zone ${TZ}) - ${sql.raw(`interval '${count - 1} ${unit}'`)},
                    date_trunc(${unit}, now() at time zone ${TZ}),
                    ${sql.raw(`interval '1 ${unit}'`)}
                ) as start
            ),
            ev as (${EVENTS})
            select to_char(s.start, ${unit === "day" ? "YYYY-MM-DD" : "YYYY-MM"}) as label,
                (select count(*) from users u where u.role <> ${ADMIN} and date_trunc(${unit}, u.created_at at time zone ${TZ}) = s.start) as signups,
                (select count(*) from ev where date_trunc(${unit}, ev.created_at at time zone ${TZ}) = s.start) as transactions,
                (select coalesce(sum(amount), 0) from ev where date_trunc(${unit}, ev.created_at at time zone ${TZ}) = s.start) as volume,
                (select count(distinct user_id) from ev where date_trunc(${unit}, ev.created_at at time zone ${TZ}) = s.start) as active
            from slots s order by s.start
        `);
        const shape = (list: Row[]) => list.map((r) => ({ label: String(r.label), signups: n(r.signups), transactions: n(r.transactions), volumeNgn: n(r.volume), activeUsers: n(r.active) }));
        const [daily, monthly] = await Promise.all([make("day", 30), make("month", 12)]);
        return { daily: shape(daily), monthly: shape(monthly) };
    }

    /** Where the money goes: completed sends and receives by currency and country, with their share */
    async countries() {
        const list = await rows(sql`
            select case when t.from_currency = 'NGN' then t.currency else t.from_currency end as currency,
                coalesce(d.country, '') as country,
                count(*) as count,
                coalesce(sum(coalesce(t.ngn_value, d.from_amount)), 0) as volume
            from transactions t
            join users u on u.id = t.user_id and u.role <> ${ADMIN}
            left join transaction_details d on d.transaction_id = t.id
            where t.status = 'completed' and (t.from_currency = 'NGN') <> (t.currency = 'NGN')
            group by 1, 2 order by count(*) desc
        `);
        const total = list.reduce((s, r) => s + n(r.count), 0);
        return list.map((r) => ({ currency: String(r.currency), country: String(r.country || ""), count: n(r.count), volumeNgn: n(r.volume), share: pct(n(r.count), total) }));
    }

    /**
     * Any dates an admin picks (Lagos days, `from` to `to` inclusive): the totals,
     * the same length of time just before for comparison, day by day, and where
     * the money went. At most a year at a time.
     */
    async range(from: string, to: string) {
        const day = /^\d{4}-\d{2}-\d{2}$/;
        if (!day.test(from) || !day.test(to)) throw new RangeError("Pick dates like 2026-12-01");
        const start = new Date(`${from}T00:00:00Z`), end = new Date(`${to}T00:00:00Z`);
        if (isNaN(+start) || isNaN(+end) || end < start) throw new RangeError("The end date must be on or after the start date");
        const days = Math.round((+end - +start) / 86_400_000) + 1;
        if (days > 366) throw new RangeError("Pick up to a year at a time");
        const totals = async (a: string, b: string) => {
            const [r] = await rows(sql`
                with ev as (${EVENTS}),
                w as (select ${a}::date as s, (${b}::date + 1) as e)
                select
                    (select count(*) from users, w where role <> ${ADMIN} and (created_at at time zone ${TZ})::date >= w.s and (created_at at time zone ${TZ})::date < w.e) as signups,
                    (select count(*) from users, w where role <> ${ADMIN} and identity_verified_at is not null and (identity_verified_at at time zone ${TZ})::date >= w.s and (identity_verified_at at time zone ${TZ})::date < w.e) as kyc,
                    (select count(*) from ev, w where (created_at at time zone ${TZ})::date >= w.s and (created_at at time zone ${TZ})::date < w.e) as events,
                    (select coalesce(sum(amount), 0) from ev, w where (created_at at time zone ${TZ})::date >= w.s and (created_at at time zone ${TZ})::date < w.e) as volume,
                    (select count(distinct user_id) from ev, w where (created_at at time zone ${TZ})::date >= w.s and (created_at at time zone ${TZ})::date < w.e) as active
            `);
            return { signups: n(r?.signups), kyc: n(r?.kyc), transactions: n(r?.events), volumeNgn: n(r?.volume), activeUsers: n(r?.active) };
        };
        const iso = (d: Date) => d.toISOString().slice(0, 10);
        const prevEnd = new Date(+start - 86_400_000), prevStart = new Date(+start - days * 86_400_000);
        const [current, previous, daily, countries] = await Promise.all([
            totals(from, to),
            totals(iso(prevStart), iso(prevEnd)),
            rows(sql`
                with slots as (select generate_series(${from}::date, ${to}::date, interval '1 day')::date as d),
                ev as (${EVENTS})
                select to_char(s.d, 'YYYY-MM-DD') as label,
                    (select count(*) from users u where u.role <> ${ADMIN} and (u.created_at at time zone ${TZ})::date = s.d) as signups,
                    (select count(*) from ev where (ev.created_at at time zone ${TZ})::date = s.d) as transactions,
                    (select coalesce(sum(amount), 0) from ev where (ev.created_at at time zone ${TZ})::date = s.d) as volume,
                    (select count(distinct user_id) from ev where (ev.created_at at time zone ${TZ})::date = s.d) as active
                from slots s order by s.d
            `),
            rows(sql`
                select case when t.from_currency = 'NGN' then t.currency else t.from_currency end as currency,
                    coalesce(d.country, '') as country, count(*) as count,
                    coalesce(sum(coalesce(t.ngn_value, d.from_amount)), 0) as volume
                from transactions t
                join users u on u.id = t.user_id and u.role <> ${ADMIN}
                left join transaction_details d on d.transaction_id = t.id
                where t.status = 'completed' and (t.from_currency = 'NGN') <> (t.currency = 'NGN')
                  and (t.created_at at time zone ${TZ})::date between ${from}::date and ${to}::date
                group by 1, 2 order by count(*) desc
            `),
        ]);
        const change = (c: number, p: number) => (p > 0 ? r1(((c - p) / p) * 100) : c > 0 ? null : 0);
        const compare = Object.fromEntries(Object.entries(current).map(([k, c]) => {
            const p = (previous as Record<string, number>)[k];
            return [k, { current: c, previous: p, change: change(c, p) }];
        }));
        const total = countries.reduce((sum, r) => sum + n(r.count), 0);
        return {
            from, to, days, previousFrom: iso(prevStart), previousTo: iso(prevEnd),
            totals: compare,
            daily: daily.map((r) => ({ label: String(r.label), signups: n(r.signups), transactions: n(r.transactions), volumeNgn: n(r.volume), activeUsers: n(r.active) })),
            countries: countries.map((r) => ({ currency: String(r.currency), country: String(r.country || ""), count: n(r.count), volumeNgn: n(r.volume), share: pct(n(r.count), total) })),
        };
    }

    /** How people who signed up between two dates (Lagos time) heard about us, and why they opened the account */
    async sources(from?: string, to?: string) {
        const day = /^\d{4}-\d{2}-\d{2}$/;
        if ((from && !day.test(from)) || (to && !day.test(to))) throw new RangeError("Pick dates like 2026-12-01");
        const end = to || from;
        if (from && end && end < from) throw new RangeError("The end date must be on or after the start date");
        const within = from && end
            ? sql`and (created_at at time zone ${TZ})::date >= ${from}::date and (created_at at time zone ${TZ})::date <= ${end}::date`
            : sql``;
        const by = async (expr: ReturnType<typeof sql>) => (await rows(sql`
            select ${expr} as label, count(*) as count from users where role <> ${ADMIN} ${within} group by 1 order by count(*) desc
        `)).map((r) => ({ label: String(r.label ?? "Unknown"), count: n(r.count) }));
        const [hearAboutUs, purpose] = await Promise.all([
            by(sql`coalesce(nullif(hear_about_us, ''), 'Unknown')`),
            by(sql`coalesce(nullif(purpose, ''), 'Unknown')`),
        ]);
        const withShare = (list: { label: string; count: number }[]) => {
            const total = list.reduce((sum, r) => sum + r.count, 0);
            return list.map((r) => ({ ...r, share: pct(r.count, total) }));
        };
        return { from: from ?? null, to: end ?? null, hearAboutUs: withShare(hearAboutUs), purpose: withShare(purpose) };
    }

    /**
     * When people transact (Lagos time), optionally between dates: a weekday ×
     * hour grid, each day of the month, and each month, with counts and naira
     * volume. Transactions are the successful wallet movements (deposits,
     * receives, sends, withdrawals, exchanges).
     */
    async timing(from?: string, to?: string) {
        const day = /^\d{4}-\d{2}-\d{2}$/;
        if ((from && !day.test(from)) || (to && !day.test(to))) throw new RangeError("Pick dates like 2026-12-01");
        const end = to || from;
        if (from && end && end < from) throw new RangeError("The end date must be on or after the start date");
        const within = from && end
            ? sql`where (created_at at time zone ${TZ})::date >= ${from}::date and (created_at at time zone ${TZ})::date <= ${end}::date`
            : sql``;
        const grouped = (expr: ReturnType<typeof sql>) => rows(sql`
            with ev as (${EVENTS})
            select ${expr} as k, count(*) as count, coalesce(sum(amount), 0) as volume from ev ${within} group by 1
        `);
        const [grid, dom, months] = await Promise.all([
            rows(sql`
                with ev as (${EVENTS})
                select extract(isodow from created_at at time zone ${TZ})::int as dow, extract(hour from created_at at time zone ${TZ})::int as hour,
                    count(*) as count, coalesce(sum(amount), 0) as volume
                from ev ${within} group by 1, 2
            `),
            grouped(sql`extract(day from created_at at time zone ${TZ})::int`),
            grouped(sql`extract(month from created_at at time zone ${TZ})::int`),
        ]);
        return {
            from: from ?? null, to: end ?? null, timezone: TZ,
            // dow: 1 = Monday … 7 = Sunday
            hourly: grid.map((r) => ({ dow: n(r.dow), hour: n(r.hour), count: n(r.count), volume: n(r.volume) })),
            dayOfMonth: Array.from({ length: 31 }, (_, i) => {
                const r = dom.find((x) => n(x.k) === i + 1);
                return { day: i + 1, count: n(r?.count), volume: n(r?.volume) };
            }),
            month: Array.from({ length: 12 }, (_, i) => {
                const r = months.find((x) => n(x.k) === i + 1);
                return { month: i + 1, count: n(r?.count), volume: n(r?.volume) };
            }),
        };
    }

    /** Sign-ups by country, Nigerian state, age band, gender (from the ID record, when known), how they heard about us and why they opened the account */
    async signups() {
        const by = async (expr: ReturnType<typeof sql>) => (await rows(sql`
            select ${expr} as label, count(*) as count from users where role <> ${ADMIN} group by 1 order by count(*) desc
        `)).map((r) => ({ label: String(r.label ?? "Unknown"), count: n(r.count) }));
        const [country, state, age, gender, hearAboutUs, purpose] = await Promise.all([
            by(sql`coalesce(nullif(country_of_residence, ''), 'Unknown')`),
            by(sql`coalesce(nullif(identity_address_parts->>'state', ''), 'Unknown')`),
            by(sql`case
                when identity_dob is null or identity_dob !~ '^\\d{4}-\\d{2}-\\d{2}$' then 'Unknown'
                when date_part('year', age(identity_dob::date)) < 25 then '18–24'
                when date_part('year', age(identity_dob::date)) < 35 then '25–34'
                when date_part('year', age(identity_dob::date)) < 45 then '35–44'
                when date_part('year', age(identity_dob::date)) < 55 then '45–54'
                else '55+' end`),
            by(sql`coalesce(initcap(identity_gender), 'Unknown')`),
            // Raw option keys ("instagram", "friends"…); the admin page names them
            by(sql`coalesce(nullif(hear_about_us, ''), 'Unknown')`),
            by(sql`coalesce(nullif(purpose, ''), 'Unknown')`),
        ]);
        const withShare = (list: { label: string; count: number }[]) => {
            const total = list.reduce((s, r) => s + r.count, 0);
            return list.map((r) => ({ ...r, share: pct(r.count, total) }));
        };
        return {
            country: withShare(country), state: withShare(state), age: withShare(age), gender: withShare(gender),
            hearAboutUs: withShare(hearAboutUs), purpose: withShare(purpose),
        };
    }

    /** The standard health numbers: activity, speed to first use, sizes, failures, retention, users drifting away */
    async health() {
        const [r] = await rows(sql`
            with ev as (${EVENTS}),
            firsts as (
                select u.id, u.created_at as signed, min(ev.created_at) as first_event, max(ev.created_at) as last_event
                from users u join ev on ev.user_id = u.id where u.role <> ${ADMIN} group by u.id, u.created_at
            )
            select
                (select count(distinct user_id) from ev where created_at >= now() - interval '1 day') as dau,
                (select count(distinct user_id) from ev where created_at >= now() - interval '7 days') as wau,
                (select count(distinct user_id) from ev where created_at >= now() - interval '30 days') as mau,
                (select percentile_cont(0.5) within group (order by extract(epoch from (first_event - signed)) / 86400) from firsts) as median_days_to_first,
                (select avg(amount) from ev) as avg_amount,
                (select percentile_cont(0.5) within group (order by amount) from ev) as median_amount,
                (select count(*) from firsts where last_event < now() - interval '30 days' and last_event >= now() - interval '120 days') as at_risk,
                (select count(*) from firsts where last_event < now() - interval '120 days') as dormant
        `);
        const providers = await rows(sql`
            select t.detail_type as provider, count(*) as total,
                count(*) filter (where t.status = 'failed') as failed,
                count(*) filter (where t.status = 'completed') as completed
            from transactions t join users u on u.id = t.user_id and u.role <> ${ADMIN}
            group by 1 order by count(*) desc
        `);
        // Of each sign-up month (last 6), the share who moved money in that month and each of the next three
        const cohorts = await rows(sql`
            with ev as (${EVENTS}),
            c as (select id, date_trunc('month', created_at at time zone ${TZ}) as cohort from users where role <> ${ADMIN}
                  and created_at >= date_trunc('month', now() at time zone ${TZ}) - interval '5 months')
            select to_char(c.cohort, 'YYYY-MM') as cohort, count(*) as size,
                count(*) filter (where exists (select 1 from ev where ev.user_id = c.id and date_trunc('month', ev.created_at at time zone ${TZ}) = c.cohort)) as m0,
                count(*) filter (where exists (select 1 from ev where ev.user_id = c.id and date_trunc('month', ev.created_at at time zone ${TZ}) = c.cohort + interval '1 month')) as m1,
                count(*) filter (where exists (select 1 from ev where ev.user_id = c.id and date_trunc('month', ev.created_at at time zone ${TZ}) = c.cohort + interval '2 months')) as m2,
                count(*) filter (where exists (select 1 from ev where ev.user_id = c.id and date_trunc('month', ev.created_at at time zone ${TZ}) = c.cohort + interval '3 months')) as m3
            from c group by c.cohort order by c.cohort
        `);
        return {
            activeUsers: { day: n(r?.dau), week: n(r?.wau), month: n(r?.mau) },
            medianDaysToFirstTransaction: r?.median_days_to_first === null || r?.median_days_to_first === undefined ? null : r1(n(r.median_days_to_first)),
            averageAmountNgn: Math.round(n(r?.avg_amount)),
            medianAmountNgn: Math.round(n(r?.median_amount)),
            atRisk: n(r?.at_risk),
            dormant: n(r?.dormant),
            providers: providers.map((p) => ({ provider: String(p.provider), total: n(p.total), failed: n(p.failed), completed: n(p.completed), failureRate: pct(n(p.failed), n(p.total)) })),
            retention: cohorts.map((c) => ({ cohort: String(c.cohort), size: n(c.size), months: [pct(n(c.m0), n(c.size)), pct(n(c.m1), n(c.size)), pct(n(c.m2), n(c.size)), pct(n(c.m3), n(c.size))] })),
        };
    }

    async all() {
        const [funnel, comparisons, series, countries, signups, health] = await Promise.all([
            this.funnel(), this.comparisons(), this.series(), this.countries(), this.signups(), this.health(),
        ]);
        return { funnel, comparisons, series, countries, signups, health, generatedAt: new Date().toISOString() };
    }
}

export default new AnalyticsService();
