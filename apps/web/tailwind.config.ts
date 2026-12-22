import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}", "./lib/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        cream: {
          50: "#ffffff",
          100: "#f6f3f0",
          200: "#e8e2db",
        },
        ink: {
          500: "#6f675f",
          700: "#4a433d",
          900: "#1a120e",
        },
        saffron: {
          50: "#fff4ec",
          100: "#ffe3d2",
          500: "#ff7a3c",
          600: "#ff5a1f",
          700: "#c2410c",
        },
        leaf: {
          50: "#eefaf3",
          600: "#0f8f4a",
          700: "#0b6e38",
        },
      },
      boxShadow: {
        card: "0 16px 40px -24px rgba(26, 18, 14, 0.35)",
        bar: "0 -8px 30px -18px rgba(26, 18, 14, 0.35)",
      },
      fontFamily: {
        sans: ["var(--font-sans)", "ui-sans-serif", "system-ui", "sans-serif"],
      },
    },
  },
  plugins: [],
};

export default config;
