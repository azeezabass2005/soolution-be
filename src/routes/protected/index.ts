import { Router, Request, Response, NextFunction } from "express";
import authMiddleware from "../../middlewares/auth.middleware";
import { moneyGuard } from "../../middlewares/operations.middleware";
import { featureGuard } from "../../middlewares/features.middleware";
import { adminActivityLogger } from "../../middlewares/admin-activity.middleware";
import { userActivityLogger } from "../../middlewares/user-activity.middleware";
import featuresController from "../../controllers/base/protected/features.controller";
import exchangeRateController from "../../controllers/base/protected/exchange-rate-controller";
import logsController from "../../controllers/base/protected/logs.controller";
import userController from "../../controllers/base/protected/user.controller";
import partnerController from "../../controllers/base/protected/partner.controller";
import transactionController from "../../controllers/base/protected/transaction.controller";
import bankAccountDetailsController from "../../controllers/base/protected/bank-account-details.controller";
import identityController from "../../controllers/base/protected/identity.controller";
import dashboardController from "../../controllers/base/protected/dashboard.controller";
import yellowCardTransactionController from "../../controllers/base/protected/yellowcard-transaction.controller";
import ogatewayTransactionController from "../../controllers/base/protected/ogateway-transaction.controller";
import walletController from "../../controllers/base/protected/wallet.controller";
import pinController from "../../controllers/base/protected/pin.controller";
import adminLedgerController from "../../controllers/base/protected/admin/ledger.controller";
import adminReconciliationController from "../../controllers/base/protected/admin/reconciliation.controller";
import adminWebhooksController from "../../controllers/base/protected/admin/webhooks.controller";
import adminEventsController from "../../controllers/base/protected/admin/events.controller";
import adminSuspenseController from "../../controllers/base/protected/admin/suspense.controller";
import adminPlatformSettingsController from "../../controllers/base/protected/admin/platform-settings.controller";
import adminWhatsAppController from "../../controllers/base/protected/admin/whatsapp.controller";
import adminFincraController from "../../controllers/base/protected/admin/fincra.controller";
import adminOGatewayController from "../../controllers/base/protected/admin/ogateway.controller";
import adminConversionsController from "../../controllers/base/protected/admin/conversions.controller";
import adminSpotflowController from "../../controllers/base/protected/admin/spotflow.controller";
import adminProviderAccountsController from "../../controllers/base/protected/admin/provider-accounts.controller";
import adminDashboardLayoutController from "../../controllers/base/protected/admin/dashboard-layout.controller";
import ghanaAccountController from "../../controllers/base/protected/ghana-account.controller";
import adminHyperRailsController from "../../controllers/base/protected/admin/hyperrails.controller";
import adminInsightsController from "../../controllers/base/protected/admin/insights.controller";
import adminTreasuryMovesController from "../../controllers/base/protected/admin/treasury-moves.controller";
import kycController from "../../controllers/base/protected/kyc.controller";
import beneficiaryController from "../../controllers/base/protected/beneficiary.controller";
import paymentLinkController from "../../controllers/base/protected/payment-link.controller";
import bankController from "../../controllers/base/protected/bank.controller";
import adminTeamController from "../../controllers/base/protected/admin/team.controller";
import notificationsController from "../../controllers/base/protected/notifications.controller";
import adminApprovalsController from "../../controllers/base/protected/admin/approvals.controller";
import adminAnalyticsController from "../../controllers/base/protected/admin/analytics.controller";
import adminMarketingController from "../../controllers/base/protected/admin/marketing.controller";
import pushController from "../../controllers/base/protected/push.controller";
import providerRoutesController from "../../controllers/base/protected/provider-routes.controller";
import accountNamesController from "../../controllers/base/protected/account-names.controller";
import fincraSendController from "../../controllers/base/protected/fincra-send.controller";
import ogatewayPaymentsController from "../../controllers/base/protected/ogateway-payments.controller";
import adminProviderRoutesController from "../../controllers/base/protected/admin/provider-routes.controller";
import adminReceiveHoldsController from "../../controllers/base/protected/admin/receive-holds.controller";
import supportController from "../../controllers/base/protected/support.controller";
import adminSupportController from "../../controllers/base/protected/admin/support.controller";
import adminInviteController from "../../controllers/base/protected/admin-invite.controller";

const path = "/protected";
const protectedRouter = Router();

protectedRouter.use(path, async (req: Request, res: Response, next: NextFunction) => {
    try {
        await authMiddleware.validateAuthorization(req, res, next);
        // next()
    } catch (error) {
        next(error);
    }
});

// What customers do and try (with the outcome), before anything can refuse them
protectedRouter.use(path, userActivityLogger);
// Pause switch and per-user freezes, in front of every route that moves money
protectedRouter.use(path, moneyGuard);
// Features an admin has turned off or kept to beta users
protectedRouter.use(path, featureGuard);
// Every change an admin makes goes in the activity log
protectedRouter.use(path, adminActivityLogger);

protectedRouter.use(`${path}/exchange-rates`, exchangeRateController);
protectedRouter.use(`${path}/logs`, logsController);
protectedRouter.use(`${path}/users`, userController);
protectedRouter.use(`${path}/partners`, partnerController);
protectedRouter.use(`${path}/transactions`, transactionController);
protectedRouter.use(`${path}/bank-account-details`, bankAccountDetailsController);
protectedRouter.use(`${path}/identity`, identityController);
protectedRouter.use(`${path}/dashboard`, dashboardController);
protectedRouter.use(`${path}/yellowcard`, yellowCardTransactionController);
protectedRouter.use(`${path}/ogateway`, ogatewayTransactionController);
protectedRouter.use(`${path}/ghs`, ogatewayTransactionController);
protectedRouter.use(`${path}/wallet`, walletController);
protectedRouter.use(`${path}/pin`, pinController);
protectedRouter.use(`${path}/beneficiaries`, beneficiaryController);
protectedRouter.use(`${path}/payment-links`, paymentLinkController);
protectedRouter.use(`${path}/banks`, bankController);
protectedRouter.use(`${path}/notifications`, notificationsController);
protectedRouter.use(`${path}/support`, supportController);
protectedRouter.use(`${path}/features`, featuresController);
protectedRouter.use(`${path}/ghana-account`, ghanaAccountController);

// Admin routes: each controller checks the permission it needs (RoleMiddleware.can / isAdmin = super admin)
protectedRouter.use(`${path}/admin/ledger`, adminLedgerController);
protectedRouter.use(`${path}/admin/reconciliation`, adminReconciliationController);
protectedRouter.use(`${path}/admin/webhooks`, adminWebhooksController);
protectedRouter.use(`${path}/admin/events`, adminEventsController);
protectedRouter.use(`${path}/admin/suspense`, adminSuspenseController);
protectedRouter.use(`${path}/admin/platform-settings`, adminPlatformSettingsController);
protectedRouter.use(`${path}/admin/whatsapp`, adminWhatsAppController);
protectedRouter.use(`${path}/admin/fincra`, adminFincraController);
protectedRouter.use(`${path}/admin/ogateway`, adminOGatewayController);
protectedRouter.use(`${path}/admin/conversions`, adminConversionsController);
protectedRouter.use(`${path}/admin/spotflow`, adminSpotflowController);
protectedRouter.use(`${path}/admin/providers`, adminProviderAccountsController);
protectedRouter.use(`${path}/admin/dashboard-layout`, adminDashboardLayoutController);
protectedRouter.use(`${path}/admin/hyperrails`, adminHyperRailsController);
protectedRouter.use(`${path}/admin/insights`, adminInsightsController);
protectedRouter.use(`${path}/admin/money-moves`, adminTreasuryMovesController);
protectedRouter.use(`${path}/admin/team`, adminTeamController);
protectedRouter.use(`${path}/admin/approvals`, adminApprovalsController);
protectedRouter.use(`${path}/admin/analytics`, adminAnalyticsController);
protectedRouter.use(`${path}/admin/marketing`, adminMarketingController);
protectedRouter.use(`${path}/push`, pushController);
protectedRouter.use(`${path}/routes`, providerRoutesController);
protectedRouter.use(`${path}/account-name`, accountNamesController);
protectedRouter.use(`${path}/fincra`, fincraSendController);
protectedRouter.use(`${path}/ogw`, ogatewayPaymentsController);
protectedRouter.use(`${path}/admin/provider-routes`, adminProviderRoutesController);
protectedRouter.use(`${path}/admin/receive-holds`, adminReceiveHoldsController);
protectedRouter.use(`${path}/admin/support`, adminSupportController);
// Any signed-in account: accept an invitation to the admin team
protectedRouter.use(`${path}/admin-invites`, adminInviteController);
protectedRouter.use(`${path}/kyc`, kycController);

export default protectedRouter;