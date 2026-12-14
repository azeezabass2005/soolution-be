import { USER_TIER, UserTier } from "./tier.constants";

/**
 * KYC (individual) / KYB (business) application definitions.
 * This is the single source of truth for steps, questions and required documents;
 * it is also sent to the frontend so both sides always agree.
 */

export const KYC_TYPE = {
    INDIVIDUAL: "individual",
    BUSINESS: "business",
} as const;

export const KYC_STATUS = {
    DRAFT: "draft",
    SUBMITTED: "submitted",
    UNDER_REVIEW: "under_review",
    APPROVED: "approved",
    REJECTED: "rejected",
} as const;

export type KycType = (typeof KYC_TYPE)[keyof typeof KYC_TYPE];
export type KycStatus = (typeof KYC_STATUS)[keyof typeof KYC_STATUS];

/** Statuses in which the applicant may still edit their application */
export const KYC_EDITABLE_STATUSES: KycStatus[] = [KYC_STATUS.DRAFT, KYC_STATUS.REJECTED];

/** Statuses an admin may move an application into, and the statuses each may come from */
export const KYC_ADMIN_TRANSITIONS: Record<string, KycStatus[]> = {
    [KYC_STATUS.UNDER_REVIEW]: [KYC_STATUS.SUBMITTED],
    [KYC_STATUS.APPROVED]: [KYC_STATUS.SUBMITTED, KYC_STATUS.UNDER_REVIEW],
    [KYC_STATUS.REJECTED]: [KYC_STATUS.SUBMITTED, KYC_STATUS.UNDER_REVIEW],
};

export const KYC_STEP = {
    GENERAL: "general",
    PERSONAL: "personal",
    UBOS: "ubos",
    DIRECTORS: "directors",
    QUESTIONNAIRE: "questionnaire",
    DOCUMENTS: "documents",
} as const;

export type KycStep = (typeof KYC_STEP)[keyof typeof KYC_STEP];

/**
 * Ordered data steps per application type and tier (the final review step is not stored).
 *   Business (SMEs): company, UBOs & Directors, documents; no compliance Q&A.
 *   Institution: the full KYB.
 *   Individual applications are from before upgrade requests; kept so open ones can finish.
 */
export const getKycSteps = (type: KycType, tier: UserTier): KycStep[] => {
    if (type === KYC_TYPE.INDIVIDUAL) return [KYC_STEP.PERSONAL, KYC_STEP.DOCUMENTS];
    return tier >= USER_TIER.INSTITUTION
        ? [KYC_STEP.GENERAL, KYC_STEP.UBOS, KYC_STEP.DIRECTORS, KYC_STEP.QUESTIONNAIRE, KYC_STEP.DOCUMENTS]
        : [KYC_STEP.GENERAL, KYC_STEP.UBOS, KYC_STEP.DOCUMENTS];
};

/** Tiers each application type can apply for: individual applications were Tier 2; businesses up to Institution */
export const KYC_MAX_TIER: Record<KycType, UserTier> = {
    individual: USER_TIER.TIER_2,
    business: USER_TIER.INSTITUTION,
};

export const BUSINESS_TYPES = [
    "custodial",
    "non_custodial",
    "other_crypto",
    "it_services",
    "financial_services",
    "money_services_business",
    "others",
] as const;

/** Businesses: what they do (choose up to 3). Institutions pick an institution type (BUSINESS_TYPES) instead. */
export const INDUSTRIES = [
    "Accounting & Audit", "Advertising & Marketing", "Agriculture & Agro-processing", "Air Transport & Aviation", "Architecture & Design",
    "Arts, Crafts & Culture", "Automotive Sales & Repair", "Banking (Licensed)", "Beauty, Cosmetics & Personal Care", "Biotechnology",
    "Building Materials", "Business Consulting", "Chemicals", "Childcare & Early Education", "Cleaning & Facility Management",
    "Clothing, Fashion & Textiles", "Construction & Civil Engineering", "Courier, Delivery & Logistics", "Cybersecurity", "Dairy & Livestock",
    "E-commerce & Online Retail", "Education & Training", "Electrical & Electronics", "Electricity & Power", "Engineering Services",
    "Entertainment, Film & Music", "Events & Weddings", "Export & Import Trading", "Fintech & Payments", "Fisheries & Aquaculture",
    "Food & Beverage Manufacturing", "Forestry & Timber", "Freight Forwarding & Clearing", "Furniture & Interior Design", "Gaming & Esports",
    "General Merchandise & Trading", "Health & Fitness", "Healthcare & Hospitals", "Hotels & Hospitality", "Human Resources & Recruitment",
    "Insurance", "Investment Management", "IT Services & Software", "Jewellery & Precious Metals", "Laboratories & Diagnostics",
    "Legal Services", "Manufacturing (General)", "Maritime & Shipping", "Media, Publishing & Broadcasting", "Medical Equipment & Supplies",
    "Mining & Quarrying", "Mobile Phones & Accessories", "NGO & Non-profit", "Oil & Gas", "Packaging & Printing",
    "Pharmaceuticals", "Photography & Creative Studios", "Plastics & Rubber", "Real Estate & Property", "Religious Organisation",
    "Renewable Energy & Solar", "Restaurants & Catering", "Retail (Physical Stores)", "Security Services", "Sports & Recreation",
    "Supermarkets & Groceries", "Telecommunications", "Tourism & Travel Agencies", "Transport & Haulage", "Vehicle Hire & Ride-hailing",
    "Waste Management & Recycling", "Water Supply & Treatment", "Wholesale & Distribution", "Others",
] as const;
export const MAX_INDUSTRIES = 3;

/** Businesses: what they'll use Solution Pay for (choose up to 5) */
export const BUSINESS_PURPOSES = [
    "Paying overseas suppliers", "Receiving payments from customers abroad", "Importing goods", "Exporting goods",
    "Paying staff or contractors abroad", "School fees and education payments", "Travel and tourism payments", "Paying for software and online services",
    "Investment and treasury", "Settling with business partners", "Remittances for customers", "Marketplace or platform payouts",
    "Medical payments", "Others",
] as const;
export const MAX_BUSINESS_PURPOSES = 5;

export const TRANSACTION_PURPOSES = [
    "business_operations",
    "investment",
    "trading",
    "services",
    "personal",
    "others",
] as const;

export const LEGAL_ENTITY_TYPES = [
    "llc",
    "sole_proprietorship",
    "partnership",
    "corporation",
    "non_profit",
    "others",
] as const;

export const SOURCES_OF_FUNDS = [
    "employment",
    "business_income",
    "investments",
    "savings",
    "inheritance",
    "others",
] as const;

export const ID_TYPES = ["passport", "national_id", "drivers_license", "voters_card"] as const;

export interface KycQuestion {
    key: string;
    title: string;
    question: string;
    description?: string;
}

const SANCTIONED_COUNTRIES_TEXT = "Including: Abkhazia, Afghanistan, Angola, Balkans, Belarus, Bosnia & Herzegovina, Burundi, Central African Republic, Congo, Cuba, Democratic People's Republic of North Korea, Democratic Republic of the Congo, Ukraine (including regions Donetsk, Crimea and Luhansk), Eritrea, Ethiopia, Guatemala, Guinea, Guinea-Bissau, Haiti, Iran, Iraq, Kosovo, Lebanon, Liberia, Libya, Macedonia (North), Mali, Moldova, Montenegro, Myanmar (Burma), Nagorno-Karabakh, Nicaragua, Niger, Northern Cyprus, Russia, Sahrawi Arab Democratic Republic, Serbia, Slovenia, Somalia, Somaliland, South Ossetia, South Sudan, Sudan, Syria, Tunisia, Türkiye, Vanuatu, Venezuela, Yemen, Zimbabwe";

export const KYC_QUESTIONS: Record<KycType, KycQuestion[]> = {
    business: [
        {
            key: "sanctionedCountries",
            title: "Sanctioned Countries Business Activities",
            question: "Do you have business activities in sanctioned countries?",
            description: SANCTIONED_COUNTRIES_TEXT,
        },
        {
            key: "cisCountries",
            title: "CIS Countries Business Activities",
            question: "Do you have business activities in CIS countries?",
            description: "CIS countries include: Russia, Azerbaijan, Uzbekistan, Turkmenistan, Armenia, Moldova, Ukraine, Tajikistan, Kazakhstan, Kyrgyzstan & Belarus",
        },
        {
            key: "regulatoryFines",
            title: "Regulatory Fines or Sanctions",
            question: "Have you or your organization been issued regulatory fines or sanctions?",
            description: "This includes officers, directors, key employees, or majority shareholders who have been issued regulatory fines or sanctions, or are currently part of any regulatory investigations",
        },
        {
            key: "criminalComplaints",
            title: "Criminal Complaints or Civil Litigation",
            question: "Have you or your organization been involved in criminal complaints or civil litigation?",
            description: "This includes officers, directors, key employees or majority shareholders who have been convicted or are currently part of any civil litigation or criminal complaints",
        },
        {
            key: "bankruptcy",
            title: "Bankruptcy Declaration",
            question: "Have you or your organization declared bankruptcy?",
            description: "This includes officers, directors, key employees, affiliates or majority shareholders who have ever declared bankruptcy",
        },
    ],
    individual: [
        {
            key: "politicallyExposed",
            title: "Politically Exposed Person (PEP)",
            question: "Are you, or is a close family member or associate, a politically exposed person?",
            description: "A PEP is someone who holds or has held a prominent public function, e.g. head of state, senior politician, senior government, judicial or military official, or senior executive of a state-owned company",
        },
        {
            key: "sanctionedCountries",
            title: "Sanctioned Countries Activities",
            question: "Do you send or receive funds to or from sanctioned countries?",
            description: SANCTIONED_COUNTRIES_TEXT,
        },
        {
            key: "criminalComplaints",
            title: "Criminal Complaints or Civil Litigation",
            question: "Have you been convicted of, or are you currently involved in, any criminal complaint or civil litigation?",
        },
        {
            key: "bankruptcy",
            title: "Bankruptcy Declaration",
            question: "Have you ever declared bankruptcy?",
        },
    ],
};

export interface KycDocumentDefinition {
    slot: string;
    label: string;
    description?: string;
    required: boolean;
    requiresIssueDate: boolean;
    /** Optional documents offered with a tick ("I have this") */
    optionalTick?: boolean;
}

/** After the incorporation certificate: ticked if the business has them */
const OPTIONAL_COMPANY_DOCUMENTS: KycDocumentDefinition[] = [
    { slot: "status_report", label: "Status report (CAC)", description: "The company's current status report", required: false, requiresIssueDate: false, optionalTick: true },
    { slot: "memorandum_articles", label: "Memorandum & Articles of Association", required: false, requiresIssueDate: false, optionalTick: true },
    { slot: "board_resolution", label: "Board resolution", description: "Authorising the account and who can act on it", required: false, requiresIssueDate: false, optionalTick: true },
];

const CERTIFICATE_OF_INCORPORATION: KycDocumentDefinition = {
    slot: "certificate_of_incorporation",
    label: "Certificate of incorporation",
    required: true,
    requiresIssueDate: true,
};

const BUSINESS_PROOF_OF_ADDRESS: KycDocumentDefinition = {
    slot: "proof_of_address",
    label: "Proof of address for office address (Legal entity)",
    description: "Utility bill / rent agreement / bank statement issued within 3 months",
    required: true,
    requiresIssueDate: true,
};

/** Documents for the full KYB (Tier 3) and individual KYC */
const KYC_DOCUMENTS: Record<KycType, KycDocumentDefinition[]> = {
    business: [
        CERTIFICATE_OF_INCORPORATION,
        {
            slot: "memorandum_articles",
            label: "Memorandum/Articles of Association",
            required: true,
            requiresIssueDate: true,
        },
        OPTIONAL_COMPANY_DOCUMENTS[0],
        OPTIONAL_COMPANY_DOCUMENTS[2],
        {
            slot: "directors_list",
            label: "Self certified director's list",
            description: "Self certified Director's list issued/dated within the last 6 months, mentioning company name and Registration number, duly signed by the Director or the UBO. Director details should include Full name and Citizenship.",
            required: true,
            requiresIssueDate: true,
        },
        {
            slot: "shareholders_registry",
            label: "Self certified shareholders registry",
            description: "Issued/dated within the last 6 months, mentioning company name and Registration number, duly signed by the Director or the UBO",
            required: true,
            requiresIssueDate: true,
        },
        BUSINESS_PROOF_OF_ADDRESS,
    ],
    individual: [
        {
            slot: "id_front",
            label: "Government-issued ID (front)",
            description: "A clear photo or scan of the front of the ID selected in your personal information",
            required: true,
            requiresIssueDate: false,
        },
        {
            slot: "id_back",
            label: "Government-issued ID (back)",
            description: "Not required for passports",
            required: true,
            requiresIssueDate: false,
        },
        {
            slot: "proof_of_address",
            label: "Proof of address",
            description: "Utility bill / bank statement / tenancy agreement issued within 3 months, showing your name and address",
            required: true,
            requiresIssueDate: true,
        },
        {
            slot: "selfie_with_id",
            label: "Selfie holding your ID",
            description: "A clear photo of your face holding the same ID next to it",
            required: true,
            requiresIssueDate: false,
        },
    ],
};

/** Businesses (SMEs): their registration, the optional company documents, and the office address (owners' IDs come per owner) */
const BUSINESS_LITE_DOCUMENTS: KycDocumentDefinition[] = [
    { ...CERTIFICATE_OF_INCORPORATION, label: "Certificate of incorporation / business registration" },
    ...OPTIONAL_COMPANY_DOCUMENTS,
    BUSINESS_PROOF_OF_ADDRESS,
];

export const getKycDocuments = (type: KycType, tier: UserTier): KycDocumentDefinition[] => {
    if (type === KYC_TYPE.INDIVIDUAL) return KYC_DOCUMENTS.individual;
    return tier >= USER_TIER.INSTITUTION ? KYC_DOCUMENTS.business : BUSINESS_LITE_DOCUMENTS;
};

/** Document slot for a PEP UBO's source-of-funds evidence */
export const UBO_SOURCE_OF_FUNDS_PREFIX = "ubo_source_of_funds_";
/** Per owner or director: government ID, proof of address; per company owner: its incorporation documents */
export const UBO_ID_PREFIX = "ubo_id_";
export const UBO_ADDRESS_PREFIX = "ubo_address_";
export const UBO_INCORPORATION_PREFIX = "ubo_incorporation_";
export const UBO_SLOT_PREFIXES = [UBO_SOURCE_OF_FUNDS_PREFIX, UBO_ID_PREFIX, UBO_ADDRESS_PREFIX, UBO_INCORPORATION_PREFIX];
/** Any other document the business wants to add ("+"): additional_1 … additional_10 */
export const ADDITIONAL_DOCUMENT_SLOT = /^additional_([1-9]|10)$/;
export const MAX_ADDITIONAL_DOCUMENTS = 10;


export const KYC_DOCUMENT_UPLOAD = {
    maxFileSize: 20 * 1024 * 1024, // 20MB
    allowedMimeTypes: ["image/jpeg", "image/png", "image/webp", "application/pdf"],
    allowedExtensions: [".jpg", ".jpeg", ".png", ".webp", ".pdf"],
    uploadPath: "kyc/",
};
