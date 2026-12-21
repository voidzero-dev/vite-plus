import { format } from "oxfmt";

export async function formatSource(source) {
  return (await format("source.js", source)).code;
}
