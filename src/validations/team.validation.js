import { z } from "zod";

const role = z.enum(["administrator", "manager", "supervisor", "accountant"], { message: "Role must be administrator, manager, supervisor or accountant" });

export const createInvitationSchema = z.object({
  body: z.object({
    email: z.string().trim().email("Enter a valid email address").max(254),
    name: z.string().trim().min(2, "Enter the person's name").max(100),
    role,
    accessExpiresAt: z
      .string()
      .datetime({ offset: true })
      .refine((v) => new Date(v).getTime() > Date.now(), "The access end date must be in the future")
      .optional()
      .nullable(),
  }),
});

export const invitationTokenQuerySchema = z.object({
  query: z.object({ token: z.string().min(20).max(200) }),
});

export const acceptInvitationSchema = z.object({
  body: z.object({
    token: z.string().min(20).max(200),
    name: z.string().trim().min(2, "Enter your name").max(100),
    password: z
      .string()
      .min(10, "Password must be at least 10 characters")
      .max(128)
      .regex(/[A-Za-z]/, "Password must contain a letter")
      .regex(/\d/, "Password must contain a number"),
  }),
});

const uuidParams = z.object({ id: z.string().uuid("Invalid id") });
export const teamIdParamSchema = z.object({ params: uuidParams });
export const updateMemberSchema = z.object({ params: uuidParams, body: z.object({ role }) });
export const updateMemberFullSchema = z.object({
  params: uuidParams,
  body: z.object({
    role: role.optional(),
    accessExpiresAt: z.string().datetime({ offset: true }).optional().nullable(),
    suspended: z.boolean().optional(),
  }).refine((data) => Object.keys(data).length > 0, "At least one field is required"),
});
