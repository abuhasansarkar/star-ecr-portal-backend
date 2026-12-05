import { z } from "zod";

const role = z.enum(["manager", "accountant"], { message: "Role must be manager or accountant" });

export const createInvitationSchema = z.object({
  body: z.object({
    email: z.string().trim().email("Enter a valid email address").max(254),
    role,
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
