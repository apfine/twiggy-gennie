import { FEE_SCHEDULE_VERSION } from "@twiggy/contracts";

export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_KM = 6371.0088;

/** Great-circle distance in kilometres. */
export function haversineKm(a: LatLng, b: LatLng): number {
  const toRad = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Deterministic city travel estimate. 18 km/h average two-wheeler speed plus
 * four minutes of restaurant pickup. Kept simple and explicit so evals can
 * reproduce it exactly.
 */
export const TRAVEL_SPEED_KMH = 18;
export const PICKUP_MINUTES = 4;

export function travelMinutes(distanceKm: number): number {
  return Math.ceil((Math.max(0, distanceKm) / TRAVEL_SPEED_KMH) * 60) + PICKUP_MINUTES;
}

export function etaMinutes(prepMinutes: number, distanceKm: number): number {
  return Math.max(1, Math.round(prepMinutes) + travelMinutes(distanceKm));
}

export interface FeeBreakdown {
  subtotal_paise: number;
  tax_paise: number;
  delivery_fee_paise: number;
  platform_fee_paise: number;
  discount_paise: number;
  total_paise: number;
  fee_schedule_version: string;
}

/**
 * Fee schedule v1, integer paise:
 *   tax      = 5% of subtotal (half-up)
 *   delivery = ₹25 + ₹4 per started km, capped at ₹49
 *   platform = ₹5
 *   discount = ₹0
 */
export function computeFees(subtotalPaise: number, distanceKm: number): FeeBreakdown {
  const subtotal = Math.max(0, Math.round(subtotalPaise));
  // 5% tax in paise, half-up; integer division avoids float artifacts.
  const tax = Math.round(subtotal / 20);
  const km = Math.max(0, Math.ceil(distanceKm));
  const delivery = Math.min(4_900, 2_500 + 400 * km);
  const platform = 500;
  const discount = 0;
  const total = subtotal + tax + delivery + platform - discount;
  return {
    subtotal_paise: subtotal,
    tax_paise: tax,
    delivery_fee_paise: delivery,
    platform_fee_paise: platform,
    discount_paise: discount,
    total_paise: total,
    fee_schedule_version: FEE_SCHEDULE_VERSION,
  };
}

/** Total for one unit of a dish, including that unit's share of tax and fees. */
export function deliveredTotalForOne(
  unitPricePaise: number,
  distanceKm: number,
): number {
  return computeFees(unitPricePaise, distanceKm).total_paise;
}
