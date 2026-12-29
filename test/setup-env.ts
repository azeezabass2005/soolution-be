// Runs before any test module is imported, so env.config.ts sees these values.
process.env.NODE_ENV = "test";
process.env.JWT_SECRET ||= "test-jwt-secret-that-is-at-least-32-characters-long";
process.env.IDENTITY_HASH_SECRET ||= "test-identity-hash-secret-0123456789abcdef";
process.env.IDENTITY_ENCRYPTION_KEY ||= "0".repeat(64);
process.env.LOG_LEVEL ||= "error";
process.env.ADMIN_EMAILS ||= "admin@tests.solutionpay.co";
process.env.ADMIN_PHONE_NUMBERS ||= "";
process.env.LEGACY_COOKIE_DOMAINS ||= ".example.test";
// GHS → NGN conversions are switched on in the tests that cover them
process.env.FINCRA_AUTO_CONVERT_GHS ||= "false";

import "../src/polyfills";

// Quiet test output (set TEST_LOGS=true to see the app's logs)
import logger from "../src/utils/logger.utils";
if (process.env.TEST_LOGS !== "true") logger.silent = true;

// Sign-up checks where an email domain's mail goes; tests never touch the network for it
import emailPolicy from "../src/services/email-policy.service";
emailPolicy.resolveMx = async (domain: string) => [{ exchange: `mx.${domain}` }];
