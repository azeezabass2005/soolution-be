import { NextFunction, Request, Response } from "express";
import { ROLE_MAP } from "../common/constant";
import userActivityService, { describeUserAction } from "../services/user-activity.service";

/**
 * Records what a customer does or tries (sends, receives, withdrawals, quotes,
 * account checks…) with the outcome and the message they got back, once the
 * response is sent. Only routes the activity log knows are kept.
 */
export function userActivityLogger(req: Request, res: Response, next: NextFunction) {
    const user = res.locals.user;
    if (!user || user.role === ROLE_MAP.ADMIN || !describeUserAction(req.method, req.path)) return next();
    const path = req.path;
    let message: string | null = null;
    // The reason the user was shown, when refused
    const json = res.json.bind(res);
    res.json = (body: any) => {
        if (res.statusCode >= 400 && body && typeof body === "object") message = body.message || body.error || null;
        return json(body);
    };
    res.on("finish", () => {
        void userActivityService.record({
            userId: user.id,
            method: req.method,
            path,
            status: res.statusCode,
            message,
            input: req.method === "GET" ? req.query : req.body,
            userAgent: req.headers["user-agent"],
        });
    });
    return next();
}
