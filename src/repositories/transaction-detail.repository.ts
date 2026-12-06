import { and, eq } from "drizzle-orm";
import { transactionDetails } from "../db/schema";
import type { Executor } from "../db/client";
import type { TransactionDetail } from "../types/entities";
import { definedOnly, exec, isUuid, stripNulls } from "./utils";

export type NewTransactionDetail = typeof transactionDetails.$inferInsert;
export type TransactionDetailUpdate = Partial<Omit<NewTransactionDetail, "id" | "transactionId" | "createdAt" | "updatedAt">>;

class TransactionDetailRepository {
    async create(data: NewTransactionDetail, tx?: Executor): Promise<TransactionDetail> {
        const [row] = await exec(tx).insert(transactionDetails).values(data).returning();
        // Remember the number typed and the name given for it, for the next time it's typed
        // (after the surrounding work commits; a completed payment confirms it later)
        if (row?.transactionId && (row.momoNumber || row.accountNumber)) {
            const transactionId = row.transactionId;
            setTimeout(() => {
                import("../services/account-names.service")
                    .then((m) => m.default.learnFromTransaction(transactionId, { confirmed: false }))
                    .catch(() => undefined);
            }, 5_000).unref?.();
        }
        return stripNulls(row);
    }

    async findByTransactionId(transactionId: string, tx?: Executor): Promise<TransactionDetail | undefined> {
        if (!isUuid(transactionId)) return undefined;
        const [row] = await exec(tx).select().from(transactionDetails).where(eq(transactionDetails.transactionId, transactionId)).limit(1);
        return row ? stripNulls(row) : undefined;
    }

    async findByYcSequenceId(sequenceId: string): Promise<TransactionDetail | undefined> {
        const [row] = await exec().select().from(transactionDetails).where(eq(transactionDetails.ycSequenceId, sequenceId)).limit(1);
        return row ? stripNulls(row) : undefined;
    }

    async findByOgReference(reference: string): Promise<TransactionDetail | undefined> {
        const [row] = await exec().select().from(transactionDetails).where(eq(transactionDetails.ogReference, reference)).limit(1);
        return row ? stripNulls(row) : undefined;
    }

    /** By our provider reference (Fincra payout customerReference / checkout reference) */
    async findByProviderReference(reference: string): Promise<TransactionDetail | undefined> {
        const [row] = await exec().select().from(transactionDetails).where(eq(transactionDetails.providerReference, reference)).limit(1);
        return row ? stripNulls(row) : undefined;
    }

    /** By the provider's own id (e.g. the Spotflow account a payer paid into) and rail */
    async findByProviderId(providerId: string, type: string): Promise<TransactionDetail | undefined> {
        const [row] = await exec()
            .select()
            .from(transactionDetails)
            .where(and(eq(transactionDetails.providerId, providerId), eq(transactionDetails.type, type as any)))
            .limit(1);
        return row ? stripNulls(row) : undefined;
    }

    async updateByTransactionId(transactionId: string, patch: TransactionDetailUpdate, tx?: Executor): Promise<TransactionDetail | undefined> {
        if (!isUuid(transactionId)) return undefined;
        const values = definedOnly(patch as Record<string, unknown>);
        if (!Object.keys(values).length) return this.findByTransactionId(transactionId, tx);
        const [row] = await exec(tx).update(transactionDetails).set(values).where(eq(transactionDetails.transactionId, transactionId)).returning();
        return row ? stripNulls(row) : undefined;
    }

    async update(id: string, patch: TransactionDetailUpdate, tx?: Executor): Promise<TransactionDetail | undefined> {
        if (!isUuid(id)) return undefined;
        const values = definedOnly(patch as Record<string, unknown>);
        if (!Object.keys(values).length) return undefined;
        const [row] = await exec(tx).update(transactionDetails).set(values).where(eq(transactionDetails.id, id)).returning();
        return row ? stripNulls(row) : undefined;
    }
}

export const transactionDetailRepository = new TransactionDetailRepository();
export default transactionDetailRepository;
