import { NextResponse } from "next/server";
import { db } from "@/db";
import { orders, restaurants } from "@/db/schema";
import { desc, eq, inArray } from "drizzle-orm";
import { getAuthUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const user = await getAuthUser(req);
  if (!user) {
    return NextResponse.json({ error: "unauthorized", message: "Authentication required." }, { status: 401 });
  }

  const rows = await db
    .select()
    .from(orders)
    .where(eq(orders.userId, user.id))
    .orderBy(desc(orders.createdAt))
    .limit(10);

  const restaurantIds = [...new Set(rows.map((row) => row.restaurantId).filter(Boolean))];
  const restaurantRows = restaurantIds.length
    ? await db
        .select({ id: restaurants.id, name: restaurants.name })
        .from(restaurants)
        .where(inArray(restaurants.id, restaurantIds))
    : [];
  const restaurantNameById = new Map(restaurantRows.map((r) => [r.id, r.name]));

  return NextResponse.json({
    orders: rows.map((row) => ({
      ...row,
      restaurantName: restaurantNameById.get(row.restaurantId) ?? null,
    })),
  });
}
