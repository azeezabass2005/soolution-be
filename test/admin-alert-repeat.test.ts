import { describe, expect, it, vi } from "vitest";

const inbox = vi.hoisted(() => ({ toTeam: vi.fn(async () => undefined) }));
vi.mock("../src/services/inbox.service", () => ({ default: inbox }));

import NotificationService from "../src/utils/notification.utils";

describe("admin alerts", () => {
    it("sends the same alert once a day at most; a different one still goes", async () => {
        const service = new NotificationService();
        const alert = { title: "Spotflow payment of the wrong amount", message: "SP_TX_1 expected KES 100 but Spotflow reports NGN 100.", type: "reconciliation.alert", permission: "technical" } as any;
        for (let i = 0; i < 5; i++) await service.notifyAdmins("", alert);
        expect(inbox.toTeam).toHaveBeenCalledTimes(1);
        await service.notifyAdmins("", { ...alert, message: "SP_TX_2 expected KES 50 but Spotflow reports NGN 50." });
        expect(inbox.toTeam).toHaveBeenCalledTimes(2);
    });
});
