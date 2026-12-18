import { MULTI_COUNTRY_CURRENCIES } from "../common/payment-link.constants";
import beneficiaryRepository from "../repositories/beneficiary.repository";
import type { Beneficiary as IBeneficiary } from "../types/entities";
import type { BeneficiaryKind } from "../types/enums";
import errorResponseMessage, { ErrorResponseCode, ErrorSeverity } from "../common/messages/error-response-message";
import { BENEFICIARY_KIND, MAX_BENEFICIARIES_PER_USER, RMB_KINDS } from "../common/beneficiary.constants";
import { ZCreateBeneficiary } from "../validators/z-beneficiary";
import { FileUploadFactory } from "./file-upload.factory";
import logger from "../utils/logger.utils";
import accountNamesService from "./account-names.service";

const QR_MAX_BYTES = 10 * 1024 * 1024;

const badRequest = (message: string, details?: unknown) =>
    errorResponseMessage.createError(ErrorResponseCode.BAD_REQUEST, message, ErrorSeverity.LOW, details);

/** The account identifier that makes two beneficiaries the same recipient */
const identityOf = (b: Partial<Pick<IBeneficiary, "kind" | "bankName" | "accountNumber" | "momoNetwork" | "momoNumber" | "alipayNo" | "alipayName">>) => {
    const digits = (value?: string) => (value || "").replace(/[^0-9A-Za-z]/g, "").toLowerCase();
    if (b.kind === BENEFICIARY_KIND.BANK) return `${(b.bankName || "").trim().toLowerCase()}|${digits(b.accountNumber)}`;
    if (b.kind === BENEFICIARY_KIND.MOMO) return `${(b.momoNetwork || "").trim().toLowerCase()}|${digits(b.momoNumber)}`;
    return `${digits(b.alipayNo)}|${(b.alipayName || "").trim().toLowerCase()}`;
};

class BeneficiaryService {
    private uploadService = FileUploadFactory.getGeneralUploadService();

    /** The user's beneficiaries, most recently used first, optionally for one currency */
    async list(userId: string, currency?: string) {
        return beneficiaryRepository.listForUser(userId, currency);
    }

    /** A beneficiary owned by this user, or 404 (never reveals other users' beneficiaries) */
    async getOwned(userId: string, id: string) {
        const beneficiary = await beneficiaryRepository.findOwned(id, userId);
        if (!beneficiary) throw errorResponseMessage.resourceNotFound("Beneficiary");
        return beneficiary;
    }

    async create(userId: string, body: unknown, qrCode?: Express.Multer.File) {
        const parsed = ZCreateBeneficiary.safeParse(body ?? {});
        if (!parsed.success) {
            const issues = parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
            throw badRequest(issues[0].message, { issues });
        }
        const data = parsed.data as Partial<IBeneficiary> & Record<string, any>;
        const isRmb = RMB_KINDS.includes(data.kind as any);

        // Only the fields that belong to this kind are kept
        // A CFA franc recipient remembers their country (XOF in Senegal, Côte d'Ivoire, …)
        const countries = MULTI_COUNTRY_CURRENCIES[String(data.currency)];
        const country = countries ? (countries.includes(String(data.country || "")) ? String(data.country) : countries[0]) : undefined;
        const fields: Partial<IBeneficiary> = { currency: data.currency, kind: data.kind, nickname: data.nickname, country };
        if (data.kind === BENEFICIARY_KIND.BANK) Object.assign(fields, { bankName: data.bankName, bankCode: (data as any).bankCode, accountNumber: data.accountNumber, accountName: data.accountName });
        if (data.kind === BENEFICIARY_KIND.MOMO) Object.assign(fields, { momoNetwork: data.momoNetwork, momoNumber: data.momoNumber, momoName: data.momoName });
        if (isRmb) Object.assign(fields, { alipayNo: data.alipayNo, alipayName: data.alipayName, ...(data.kind === BENEFICIARY_KIND.ALIPAY ? { alipayType: data.alipayType } : {}) });

        if (isRmb) {
            if (!qrCode) throw badRequest("Upload the beneficiary's QR code", { issues: [{ path: "qrCode", message: "QR code is required" }] });
            if (!qrCode.mimetype?.startsWith("image/") || qrCode.size > QR_MAX_BYTES) {
                throw badRequest("The QR code must be an image under 10MB", { issues: [{ path: "qrCode", message: "Upload an image under 10MB" }] });
            }
        }

        const existing = await beneficiaryRepository.listForUserOfKind(userId, fields.currency!, fields.kind as BeneficiaryKind);
        // Saved before countries were kept: those are in the currency's default country
        const countryOf = (b: Partial<IBeneficiary>) => b.country ?? countries?.[0] ?? null;
        const duplicate = existing.find((b) => identityOf(b) === identityOf(fields) && countryOf(b) === countryOf(fields));
        if (duplicate) {
            throw errorResponseMessage.createError(ErrorResponseCode.RESOURCE_ALREADY_EXISTS, "You've already saved this beneficiary.", ErrorSeverity.LOW, { beneficiaryId: duplicate.id });
        }
        if ((await beneficiaryRepository.countForUser(userId)) >= MAX_BENEFICIARIES_PER_USER) {
            throw badRequest(`You can save up to ${MAX_BENEFICIARIES_PER_USER} beneficiaries. Remove one you no longer use to add another.`);
        }

        if (isRmb && qrCode) {
            const upload = await this.uploadService.uploadFile(qrCode, {
                folder: "qrcodes/beneficiaries/",
                customFilename: `${fields.kind}_qrcode_${Date.now()}`,
                makePublic: true,
            });
            if (!upload.success || !upload.file?.url) {
                logger.error("Beneficiary QR code upload failed", { userId, error: upload.error });
                throw errorResponseMessage.unableToComplete("We couldn't upload the QR code. Please try again.");
            }
            fields.qrCodeUrl = upload.file.url;
        }

        // The name typed for this number, for the next person who types it (any currency)
        if (fields.kind === BENEFICIARY_KIND.MOMO || fields.kind === BENEFICIARY_KIND.BANK) {
            const momo = fields.kind === BENEFICIARY_KIND.MOMO;
            void accountNamesService.remember({
                currency: String(fields.currency),
                kind: momo ? "momo" : "bank",
                number: momo ? fields.momoNumber : fields.accountNumber,
                name: momo ? fields.momoName : fields.accountName,
                network: momo ? fields.momoNetwork : (fields.bankName ?? null),
                country: fields.country ?? null,
            });
        }

        return beneficiaryRepository.create({
            user: userId,
            currency: fields.currency!,
            country: fields.country,
            kind: fields.kind as BeneficiaryKind,
            nickname: fields.nickname?.trim(),
            bankName: fields.bankName?.trim(),
            bankCode: fields.bankCode?.trim(),
            accountNumber: fields.accountNumber?.trim(),
            accountName: fields.accountName?.trim(),
            momoNetwork: fields.momoNetwork?.trim(),
            momoNumber: fields.momoNumber?.trim(),
            momoName: fields.momoName?.trim(),
            alipayType: fields.alipayType?.trim(),
            alipayNo: fields.alipayNo?.trim(),
            alipayName: fields.alipayName?.trim(),
            qrCodeUrl: fields.qrCodeUrl,
        });
    }

    /**
     * Changes a saved recipient's details (name, number, network or bank,
     * nickname, country for CFA currencies). Its currency and kind stay; an
     * RMB recipient keeps its QR code unless a new one is sent.
     */
    async update(userId: string, id: string, body: unknown, qrCode?: Express.Multer.File) {
        const current = await this.getOwned(userId, id);
        const parsed = ZCreateBeneficiary.safeParse({ ...(body as object ?? {}), currency: current.currency, kind: current.kind });
        if (!parsed.success) {
            const issues = parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
            throw badRequest(issues[0].message, { issues });
        }
        const data = parsed.data as Partial<IBeneficiary> & Record<string, any>;
        const isRmb = RMB_KINDS.includes(current.kind as any);
        const countries = MULTI_COUNTRY_CURRENCIES[String(current.currency)];
        const country = countries ? (countries.includes(String(data.country || "")) ? String(data.country) : (current.country ?? countries[0])) : undefined;
        const fields: Partial<IBeneficiary> = { currency: current.currency, kind: current.kind, country };
        if (current.kind === BENEFICIARY_KIND.BANK) Object.assign(fields, { bankName: data.bankName, bankCode: (data as any).bankCode, accountNumber: data.accountNumber, accountName: data.accountName });
        if (current.kind === BENEFICIARY_KIND.MOMO) Object.assign(fields, { momoNetwork: data.momoNetwork, momoNumber: data.momoNumber, momoName: data.momoName });
        if (isRmb) Object.assign(fields, { alipayNo: data.alipayNo, alipayName: data.alipayName, ...(current.kind === BENEFICIARY_KIND.ALIPAY ? { alipayType: data.alipayType } : {}) });

        // Can't be turned into another one already saved
        const others = (await beneficiaryRepository.listForUserOfKind(userId, String(current.currency), current.kind as BeneficiaryKind)).filter((b) => b.id !== current.id);
        const countryOf = (b: Partial<IBeneficiary>) => b.country ?? countries?.[0] ?? null;
        const duplicate = others.find((b) => identityOf(b) === identityOf(fields) && countryOf(b) === countryOf(fields));
        if (duplicate) {
            throw errorResponseMessage.createError(ErrorResponseCode.RESOURCE_ALREADY_EXISTS, "You've already saved this beneficiary.", ErrorSeverity.LOW, { beneficiaryId: duplicate.id });
        }

        let qrCodeUrl = current.qrCodeUrl;
        if (isRmb && qrCode) {
            if (!qrCode.mimetype?.startsWith("image/") || qrCode.size > QR_MAX_BYTES) {
                throw badRequest("The QR code must be an image under 10MB", { issues: [{ path: "qrCode", message: "Upload an image under 10MB" }] });
            }
            const upload = await this.uploadService.uploadFile(qrCode, { folder: "qrcodes/beneficiaries/", customFilename: `${current.kind}_qrcode_${Date.now()}`, makePublic: true });
            if (!upload.success || !upload.file?.url) {
                logger.error("Beneficiary QR code upload failed", { userId, error: upload.error });
                throw errorResponseMessage.unableToComplete("We couldn't upload the QR code. Please try again.");
            }
            qrCodeUrl = upload.file.url;
        }

        if (current.kind === BENEFICIARY_KIND.MOMO || current.kind === BENEFICIARY_KIND.BANK) {
            const momo = current.kind === BENEFICIARY_KIND.MOMO;
            void accountNamesService.remember({
                currency: String(current.currency),
                kind: momo ? "momo" : "bank",
                number: momo ? fields.momoNumber : fields.accountNumber,
                name: momo ? fields.momoName : fields.accountName,
                network: momo ? fields.momoNetwork : (fields.bankName ?? null),
                country: fields.country ?? null,
            });
        }

        const clean = (v?: string | null) => (v == null ? null : v.trim() || null);
        return beneficiaryRepository.update(current.id, {
            country: fields.country ?? null,
            nickname: clean(data.nickname),
            bankName: clean(fields.bankName),
            bankCode: clean(fields.bankCode),
            accountNumber: clean(fields.accountNumber),
            accountName: clean(fields.accountName),
            momoNetwork: clean(fields.momoNetwork),
            momoNumber: clean(fields.momoNumber),
            momoName: clean(fields.momoName),
            alipayType: clean(fields.alipayType),
            alipayNo: clean(fields.alipayNo),
            alipayName: clean(fields.alipayName),
            qrCodeUrl,
        } as any);
    }

    async remove(userId: string, id: string) {
        const beneficiary = await this.getOwned(userId, id);
        // The QR image stays: past transactions still link to it
        await beneficiaryRepository.delete(beneficiary.id);
    }

    async markUsed(id: string) {
        await beneficiaryRepository.touchLastUsed(id).catch(() => undefined);
    }
}

export default new BeneficiaryService();
