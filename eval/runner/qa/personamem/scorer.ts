export const UPSTREAM = "https://github.com/bowen-upenn/PersonaMem/blob/d07e6ade22e85e0e5d562247323a9c3e07553226/inference_standalone_openai.py";

function options(text: string): Set<string> {
  const lower = text.toLowerCase();
  const inParens = [...lower.matchAll(/\(([a-d])\)/g)];
  const matches = inParens.length ? inParens
    : lower.matchAll(/(?<![\p{L}\p{N}_])([a-d])(?![\p{L}\p{N}_])/gu);
  return new Set(Array.from(matches, (match) => match[1]));
}

// Port of LLMClient.extract_answer in the pinned upstream (MIT; see LICENSE).
export function extractAnswer(raw: string, gold: string): { correct: boolean; predictedAnswer: string } {
  const correctOption = gold.toLowerCase().replace(/^[() ]+|[() ]+(?![\s\S])/g, "");
  const strip = (text: string) => text.replace(/^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu, "");
  const finalTag = "<final_answer>";
  const closeTag = "</final_answer>";
  let predictedAnswer = strip(raw);
  const tagIndex = predictedAnswer.lastIndexOf(finalTag);
  if (tagIndex >= 0) predictedAnswer = strip(predictedAnswer.slice(tagIndex + finalTag.length));
  if (predictedAnswer.endsWith(closeTag)) predictedAnswer = strip(predictedAnswer.slice(0, -closeTag.length));
  const matchesGold = (text: string) => {
    const found = options(text);
    return found.size === 1 && found.has(correctOption);
  };
  return { predictedAnswer, correct: matchesGold(predictedAnswer) || matchesGold(raw) };
}
