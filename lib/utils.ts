import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function buildAdminJsonHeaders(adminToken?: string): Record<string, string> {
  const token = (adminToken ?? "").trim();
  return {
    "Content-Type": "application/json",
    ...(token ? { "x-hyperion-admin-token": token } : {}),
  };
}

export function resolveClientWebhookOverride(rawWebhookUrl?: string): string | undefined {
  if (process.env.NODE_ENV === "production") return undefined;
  const trimmed = (rawWebhookUrl ?? "").trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
