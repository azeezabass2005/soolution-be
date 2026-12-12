import { Request, Response, NextFunction } from "express";
import assistantService from "../../../services/assistant.service";
import BaseController from "../base-controller";
import multer from "multer";
import supportService, { SUPPORT_MAX_IMAGES, SUPPORT_MAX_IMAGE_BYTES, type TicketKind, type UploadedImage } from "../../../services/support.service";
import errorResponseMessage, { ErrorSeverity } from "../../../common/messages/error-response-message";

/** Screenshots with a message: up to 3 images, 5 MB each, as "images" (multipart); JSON bodies still work */
export const supportImages = (req: Request, res: Response, next: NextFunction) =>
    multer({ storage: multer.memoryStorage(), limits: { fileSize: SUPPORT_MAX_IMAGE_BYTES, files: SUPPORT_MAX_IMAGES } })
        .array("images", SUPPORT_MAX_IMAGES)(req, res, (error: any) => {
            if (!error) return next();
            const message = error?.code === "LIMIT_FILE_SIZE" ? "Each image must be 5 MB or smaller"
                : error?.code === "LIMIT_FILE_COUNT" || error?.code === "LIMIT_UNEXPECTED_FILE" ? `Attach up to ${SUPPORT_MAX_IMAGES} images`
                    : "We couldn't read your image. Please try again.";
            next(errorResponseMessage.createError(400, message, ErrorSeverity.LOW));
        });
export const filesOf = (req: Request) => ((req.files as UploadedImage[] | undefined) ?? []);

/**
 * A user's own support conversations and disputes (mounted at /protected/support):
 *   GET  /?kind=support|dispute
 *   POST /                    { kind?, subject, body, transactionId? (disputes) } (+ images[] as multipart)
 *   GET  /:id
 *   POST /:id/messages        { body } (+ images[] as multipart)
 */
class SupportController extends BaseController {
    constructor() {
        super();
        this.setupRoutes();
    }

    protected setupRoutes(): void {
        // The assistant: instant answers from our help articles (before "/:id")
        this.router.get("/assistant/suggestions", this.handle(async () => assistantService.suggestions()));
        this.router.get("/assistant/articles/:id", this.handle(async (req) => assistantService.byId(String(req.params.id))));
        this.router.post("/assistant", this.handle(async (req) => assistantService.answer(req.body?.message)));
        this.router.get("/", this.handle((req, res) => supportService.listMine(res.locals.user.id, this.kind(req.query.kind))));
        this.router.post("/", supportImages, this.handle((req, res) => supportService.open(res.locals.user.id, req.body, filesOf(req)), 201));
        this.router.get("/:id", this.handle((req, res) => supportService.getMine(res.locals.user.id, req.params.id)));
        this.router.post("/:id/messages", supportImages, this.handle((req, res) => supportService.replyAsUser(res.locals.user.id, req.params.id, req.body?.body, filesOf(req))));
    }

    private kind(value: unknown): TicketKind | undefined {
        return value === "support" || value === "dispute" ? value : undefined;
    }

    private handle(fn: (req: Request, res: Response) => Promise<unknown>, status = 200) {
        return async (req: Request, res: Response, next: NextFunction) => {
            try {
                this.sendSuccess(res, await fn(req, res), status);
            } catch (error) {
                next(error);
            }
        };
    }
}

export default new SupportController().router;
