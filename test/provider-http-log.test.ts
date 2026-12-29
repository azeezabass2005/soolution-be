import { describe, expect, it } from "vitest";
import { printable } from "../src/utils/provider-http-log";

describe("provider call logging", () => {
    it("blanks secrets and identity fields", () => {
        const out = printable({ amount: 100, apiKey: "k", sender: { idNumber: "123", dob: "01/01/1990", name: "Ade" } }) as any;
        expect(out.amount).toBe(100);
        expect(out.apiKey).toBe("[redacted]");
        expect(out.sender.idNumber).toBe("[redacted]");
        expect(out.sender.dob).toBe("[redacted]");
        // A person's name is masked to initials
        expect(out.sender.name).toBe("A•••");
    });

    it("masks customers' names, phones, account numbers, emails and addresses; keeps bank and network names", () => {
        const out = printable({
            recipient: { name: "Test Payee", phone: "+2348000001234", email: "pay@tests.solutionpay.co", address: "1 Example Road, Testville" },
            source: { accountName: "Sample Sender", accountNumber: "10000005678" },
            bankInfo: { name: "Access Bank", accountNumber: "9000000004321" },
            customer: { name: "Demo Customer", phoneNumber: "0100009876" },
            network: { name: "MTN" },
            amount: 100,
        }) as any;
        expect(out.recipient).toEqual({ name: "T••• P•••", phone: "••••1234", email: "p•••@tests.solutionpay.co", address: "[address]" });
        expect(out.source).toEqual({ accountName: "S••• S•••", accountNumber: "••••5678" });
        expect(out.bankInfo.name).toBe("Access Bank");
        expect(out.customer).toEqual({ name: "D••• C•••", phoneNumber: "••••9876" });
        expect(out.network.name).toBe("MTN");
        expect(out.amount).toBe(100);
    });

    it("squeezes an HTML answer and cuts long bodies short", () => {
        expect(printable("<html>\n  <h1>403 Forbidden</h1>\n</html>")).toBe("<html> <h1>403 Forbidden</h1> </html>");
        expect(String(printable("x".repeat(5000)))).toContain("[5000 chars]");
        expect(printable('{"message":"Insufficient balance"}')).toEqual({ message: "Insufficient balance" });
        expect(printable(undefined)).toBeUndefined();
    });
});
