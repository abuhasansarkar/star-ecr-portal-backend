import { z } from "zod";

const cvrField = z
  .string()
  .trim()
  .regex(/^\d{8}$/, "CVR must be exactly 8 digits");

const otpField = z
  .string()
  .trim()
  .regex(/^\d{6}$/, "OTP must be exactly 6 digits");

function requireCompanyAddressWhenNonCrypto(body, ctx) {
  if (body.cvr !== "00000000") {
    if (!body.companyName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Company Name is required for standard CVR registration",
        path: ["body", "companyName"],
      });
    }
    if (!body.addressStreet) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Address Street is required for standard CVR registration",
        path: ["body", "addressStreet"],
      });
    }
    if (!body.postCode) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Post Code is required for standard CVR registration",
        path: ["body", "postCode"],
      });
    }
    if (!body.city) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "City is required for standard CVR registration",
        path: ["body", "city"],
      });
    }
  }
}

export const cvrLookupSchema = z.object({
  query: z.object({
    cvr: cvrField,
  }),
});

export const checkCvrSchema = z.object({
  query: z.object({
    cvr: cvrField,
  }),
});

export const checkWhitelistQuerySchema = z.object({
  query: z.object({
    email: z.string().trim().email("Valid email query parameter is required"),
  }),
});

export const merchantSignupSchema = z
  .object({
    body: z.object({
      email: z.string().trim().email("Invalid email address"),
      password: z.string().min(8, "Password must be at least 8 characters"),
      name: z.string().trim().min(2, "Contact name must be at least 2 characters"),
      cvr: cvrField,
      companyName: z.string().trim().optional(),
      addressStreet: z.string().trim().optional(),
      addressNumber: z.string().trim().optional(),
      postCode: z.string().trim().optional(),
      city: z.string().trim().optional(),
      mobileNo: z.string().trim().max(20).optional(),
      countryCode: z.string().trim().max(2).toUpperCase().optional(),
      // The merchant ticked "I agree to the terms" (stored with the time and TERMS_VERSION).
      acceptedTerms: z.literal(true, { error: "Accept the terms of service to create an account." }),
      // Sent when someone goes back from the code step to correct their details: the sign-up it replaces.
      replaces: z.object({ email: z.string().trim().email(), password: z.string().min(1).max(200) }).optional(),
    }),
  })
  .superRefine(({ body }, ctx) => requireCompanyAddressWhenNonCrypto(body, ctx));

export const googleOnboardingSchema = z
  .object({
    body: z.object({
      cvr: cvrField,
      companyName: z.string().trim().optional(),
      addressStreet: z.string().trim().optional(),
      addressNumber: z.string().trim().optional(),
      postCode: z.string().trim().optional(),
      city: z.string().trim().optional(),
      mobileNo: z.string().trim().max(20).optional(),
      countryCode: z.string().trim().max(2).toUpperCase().optional(),
      // The merchant ticked "I agree to the terms" (stored with the time and TERMS_VERSION).
      acceptedTerms: z.literal(true, { error: "Accept the terms of service to create an account." }),
    }),
  })
  .superRefine(({ body }, ctx) => requireCompanyAddressWhenNonCrypto(body, ctx));

export const sendOtpSchema = z.object({
  body: z.object({
    email: z.string().trim().email("Invalid email address"),
    type: z.enum(["sign-in", "email-verification", "forget-password", "change-email"]),
  }),
});

export const verifyOtpSchema = z.object({
  body: z.object({
    email: z.string().trim().email("Invalid email address"),
    otp: otpField,
  }),
});

export const resetPasswordWithOtpSchema = z.object({
  body: z.object({
    email: z.string().trim().email("Invalid email address"),
    otp: otpField,
    password: z.string().min(8, "Password must be at least 8 characters"),
  }),
});

export const addWhitelistSchema = z.object({
  body: z.object({
    email: z.string().trim().email("Invalid email address"),
    merchantName: z.string().trim().min(2, "Merchant name is required").max(255),
    // Know-your-business record for a business without a Danish CVR.
    country: z.string().trim().regex(/^[A-Za-z]{2}$/, "Country must be a 2-letter ISO code, e.g. SE or DE"),
    registrationNumber: z.string().trim().min(2, "Enter the business's national registration number").max(64),
    notes: z.string().trim().max(500, "Notes can be at most 500 characters").optional(),
  }),
});

export const whitelistIdParamSchema = z.object({
  params: z.object({
    id: z.coerce.number().int().positive("Whitelist ID must be a positive integer"),
  }),
});

export const updateWhitelistSchema = z.object({
  params: z.object({
    id: z.coerce.number().int().positive("Whitelist ID must be a positive integer"),
  }),
  body: z
    .object({
      isActive: z.boolean().optional(),
      merchantName: z.string().trim().min(2, "Merchant name must be at least 2 characters").max(255).optional(),
      notes: z.string().trim().max(500).optional(),
      country: z.string().trim().regex(/^[A-Za-z]{2}$/, "Country must be a 2-letter ISO code").optional(),
      registrationNumber: z.string().trim().min(2).max(64).optional(),
    })
    .refine(
      (b) => Object.values(b).some((v) => v !== undefined),
      { message: "Provide at least one field to update" }
    ),
});

export const updateMerchantProfileSchema = z.object({
  body: z
    .object({
      name: z.string().trim().min(2, "Contact name must be at least 2 characters").max(120).optional(),
      mobileNo: z.string().trim().max(20).optional(),
      countryCode: z.string().trim().max(2).toUpperCase().optional(),
    })
    .refine(
      (b) => b.name !== undefined || b.mobileNo !== undefined || b.countryCode !== undefined,
      { message: "Provide at least one profile field to update" }
    ),
});
