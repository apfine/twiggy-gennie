import type { dishes, restaurants } from "@twiggy/db";

export type DishRow = typeof dishes.$inferSelect;
export type RestaurantRow = typeof restaurants.$inferSelect;
