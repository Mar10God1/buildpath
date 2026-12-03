import { notFound } from "next/navigation";
import { billingEnabled } from "@/lib/core/billing";
import { Billing } from "@/components/core/billing";

export const dynamic = "force-dynamic";
export const metadata = { title: "Plans and billing | BuildPath" };
export default function BillingPage() { if (!billingEnabled()) notFound(); return <Billing />; }
