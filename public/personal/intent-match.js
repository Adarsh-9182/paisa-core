export function decodeReferences(references) {
  return Object.entries(references).flatMap(([intent, vectors]) => vectors.map(encoded => {
    const bytes = Int8Array.from(atob(encoded), character => character.charCodeAt(0));
    const norm = Math.hypot(...bytes);
    return { intent, vector: Float32Array.from(bytes, x => x / norm) };
  }));
}

export function matchIntent(embedding, references) {
  const scores = new Map();
  for (const { intent, vector } of references) {
    const score = vector.reduce((sum, x, i) => sum + x * embedding[i], 0);
    scores.set(intent, Math.max(scores.get(intent) ?? -1, score));
  }
  const [first, second] = [...scores].sort((a,b) => b[1] - a[1]);
  // A weak or ambiguous match asks for clarification without running a tool.
  return first[1] >= 0.52 && first[1] - second[1] >= 0.035 ? first[0] : "outside";
}
