import { afterEach, describe, expect, it } from "vitest";
import emailPolicy, { isBlockedEmail } from "../src/services/email-policy.service";
import { signInBlock } from "../src/middlewares/operations.middleware";
import { ROLE_MAP } from "../src/common/constant";

const originalMx = emailPolicy.resolveMx;
afterEach(() => { emailPolicy.resolveMx = originalMx; });

describe("temporary and fake email addresses", () => {
    it("knows every Guerrilla Mail domain, other temporary-mail services and their subdomains", () => {
        for (const domain of ["sharklasers.com", "guerrillamail.info", "grr.la", "guerrillamail.biz", "guerrillamail.com", "guerrillamail.de",
            "guerrillamail.net", "guerrillamail.org", "guerrillamailblock.com", "pokemail.net", "spam4.me", "mailinator.com", "yopmail.com", "10minutemail.com"]) {
            expect(isBlockedEmail(`someone@${domain}`), domain).toBe(true);
        }
        expect(isBlockedEmail("x@inbox.guerrillamail.com")).toBe(true);
        expect(isBlockedEmail("RGSNFPH@GuerrillaMailBlock.com ")).toBe(true);
    });

    it("refuses reserved test names", () => {
        for (const email of ["abcdef@example.com", "a@example.org", "a@thing.test", "a@x.invalid", "a@host.localhost"]) expect(isBlockedEmail(email), email).toBe(true);
    });

    it("lets real providers through", () => {
        for (const email of ["ada@gmail.com", "ada@yahoo.com", "ada@outlook.com", "ada@icloud.com", "ada@hotmail.com", "ada@proton.me", "ada@solutionpay.co", "ada@company.com.ng"]) {
            expect(isBlockedEmail(email), email).toBe(false);
        }
    });

    it("at sign-up, refuses a new domain whose mail goes to a temporary-mail service, or that can't receive mail", async () => {
        emailPolicy.resolveMx = async () => [{ exchange: "mail.guerrillamail.com" }];
        await expect(emailPolicy.assertCanRegister("x@brand-new-alias-1.xyz")).rejects.toMatchObject({ response_code: 400 });
        emailPolicy.resolveMx = async () => { throw Object.assign(new Error("no"), { code: "ENOTFOUND" }); };
        await expect(emailPolicy.assertCanRegister("x@no-such-domain-2.xyz")).rejects.toMatchObject({ response_code: 400 });
        emailPolicy.resolveMx = async () => [{ exchange: "gmail-smtp-in.l.google.com" }];
        await expect(emailPolicy.assertCanRegister("x@real-company-3.com")).resolves.toBeUndefined();
        // DNS trouble on our side never blocks a real customer
        emailPolicy.resolveMx = async () => { throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" }); };
        await expect(emailPolicy.assertCanRegister("x@real-company-4.com")).resolves.toBeUndefined();
    });

    it("stops existing accounts with such addresses from signing in or using a session; admins aren't affected", async () => {
        expect(await signInBlock({ status: "active", role: ROLE_MAP.USER, email: "rgsnfpfh@guerrillamailblock.com" })).toMatchObject({ response_code: 403 });
        expect(await signInBlock({ status: "active", role: ROLE_MAP.USER, email: "abcdef@example.com" })).toMatchObject({ response_code: 403 });
        expect(await signInBlock({ status: "active", role: ROLE_MAP.ADMIN, email: "ops@example.com" })).toBeNull();
    });
});
