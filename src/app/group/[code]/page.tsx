import type { Metadata } from "next";
import { GroupOrderClient } from "@/components/genie/GroupOrderClient";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Group Order · Twiggy Genie",
  description:
    "Add your dishes to a shared Twiggy Genie group order and see the live per-person split.",
};

export default async function GroupOrderPage({
  params,
}: {
  params: Promise<{ code: string }>;
}) {
  const { code } = await params;
  return <GroupOrderClient code={code} />;
}
