function flag(name: string, fallback = true): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return !["0", "false", "off", "no"].includes(raw.toLowerCase());
}

export const FEATURES = {
  hinglish: flag("NEXT_PUBLIC_FEATURE_HINGLISH"),
  voice: flag("NEXT_PUBLIC_FEATURE_VOICE"),
  group: flag("NEXT_PUBLIC_FEATURE_GROUP"),
};

export type FeatureName = keyof typeof FEATURES;
