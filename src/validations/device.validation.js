import { z } from "zod";

export const createPairingCodeSchema = z.object({
  body: z.object({
    name: z.string().trim().min(1, "Give the register a name").max(100),
    branchId: z.string().uuid("Invalid branchId").nullable().optional(),
  }),
});

export const pairDeviceSchema = z.object({
  body: z.object({
    code: z.string().trim().min(8).max(16),
    terminalId: z.string().trim().min(1).max(64),
    serialNumber: z.string().trim().max(50).nullable().optional(),
    model: z.string().trim().max(50).nullable().optional(),
  }),
});

export const deviceIdParamSchema = z.object({
  params: z.object({ id: z.string().uuid("Invalid device id") }),
});
