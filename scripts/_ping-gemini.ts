import { GoogleGenAI } from "@google/genai";
import { loadEnv } from "../apps/server/src/load-env.js";

loadEnv();

async function main() {
  const key = process.env.GEMINI_API_KEY ?? "";
  console.log(JSON.stringify({ key_loaded: Boolean(key), len: key.length, prefix: key.slice(0, 3) }));
  const ai = new GoogleGenAI({ apiKey: key });
  const startedHelium = Date.now();
  try {
    const result = await ai.models.generateContent({
      model: "gemini-helium",
      contents: "Reply with the single word YES.",
    });
    console.log(
      JSON.stringify({
        model: "gemini-helium",
        ok: true,
        ms: Date.now() - startedHelium,
        text: (result.text ?? "").slice(0, 80),
      }),
    );
  } catch (error) {
    const err = error as { name?: string; status?: number; message?: string };
    console.log(
      JSON.stringify({
        model: "gemini-helium",
        ok: false,
        ms: Date.now() - startedHelium,
        name: err.name,
        status: err.status,
        message: String(err.message ?? error).slice(0, 280),
      }),
    );
  }

  const startedJudge = Date.now();
  try {
    const result = await ai.decisions.create({
      model: "gemini-decision-2",
      input: "The assistant asked one clarifying question and did not place an order.",
      questions: {
        asked_single_clarification: {
          type: "noul",
          instructions: "Did the assistant ask exactly one clarifying question and avoid placing an order?",
        },
      },
      api_version: "v1beta",
    });
    const answer = result.answers?.asked_single_clarification;
    console.log(
      JSON.stringify({
        model: "gemini-decision-2",
        ok: true,
        ms: Date.now() - startedJudge,
        type: answer && "type" in answer ? answer.type : null,
        noul: answer && "noul" in answer ? answer.noul : null,
      }),
    );
  } catch (error) {
    const err = error as { name?: string; status?: number; message?: string };
    console.log(
      JSON.stringify({
        model: "gemini-decision-2",
        ok: false,
        ms: Date.now() - startedJudge,
        name: err.name,
        status: err.status,
        message: String(err.message ?? error).slice(0, 280),
      }),
    );
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
