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
    merchantName: z.string().trim().min(2, "Merchant name is required"),
    notes: z.string().trim().optional(),
  }),
});
