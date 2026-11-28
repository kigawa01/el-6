import type { Metadata } from "next";
import ArenaClient from "./ArenaClient";

export const metadata: Metadata = { title: "じゃんけんチェス アリーナ" };

export default function ArenaPage() {
  return <ArenaClient />;
}
