import { describe, expect, it } from "vitest";
import { printable } from "../src/utils/provider-http-log";

describe("provider call logging", () => {
    it("blanks secrets and identity fields", () => {
        const out = printable({ amount: 100, apiKey: "k", sender: { idNumber: "123", dob: "01/01/1990", name: "Ade" } }) as any;
        expect(out.amount).toBe(100);
        expect(out.apiKey).toBe("[redacted]");
        expect(out.sender.idNumber).toBe("[redacted]");
        expect(out.sender.dob).toBe("[redacted]");
        expect(out.sender.name).toBe("Ade");
    });

    it("squeezes an HTML answer and cuts long bodies short", () => {
        expect(printable("<html>\n  <h1>403 Forbidden</h1>\n</html>")).toBe("<html> <h1>403 Forbidden</h1> </html>");
        expect(String(printable("x".repeat(5000)))).toContain("[5000 chars]");
        expect(printable('{"message":"Insufficient balance"}')).toEqual({ message: "Insufficient balance" });
        expect(printable(undefined)).toBeUndefined();
    });
});
