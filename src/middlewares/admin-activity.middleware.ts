import { NextFunction, Request, Response } from "express";
import { ROLE_MAP } from "../common/constant";
import adminActivityService from "../services/admin-activity.service";

const CHANGES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Treasury Ops is sensitive: there, reads are logged too (who looked at
 * balances, moves, prices or provider accounts, and when). The transaction
 * history counts when opened from Treasury Ops (?via=treasury).
 */
export const TREASURY_PATH = /^\/admin\/(money-moves|insights|providers|ogateway|platform-settings|provider-routes)(\/|$)/;
const isTreasuryRead = (req: Request) =>
    req.method === "GET" && (TREASURY_PATH.test(req.path) || req.query?.via === "treasury");

/**
 * Logs every change an admin makes (under /protected), with the outcome, once
 * the response is sent. Reads aren't logged, except in Treasury Ops.
 */
export function adminActivityLogger(req: Request, res: Response, next: NextFunction) {
    const user = res.locals.user;
    if (!user || user.role !== ROLE_MAP.ADMIN || !(CHANGES.has(req.method) || isTreasuryRead(req))) return next();
    const path = req.path;
    const body = req.method === "GET" ? { query: req.query } : req.body;
    res.on("finish", () => {
        void adminActivityService.record({
            adminId: user.id,
            method: req.method,
            path,
            status: res.statusCode,
            ipAddress: req.ip,
            userAgent: req.headers["user-agent"],
            body,
        });
    });
    return next();
}
