#!/usr/bin/env bun
export async function main(argv: string[]): Promise<number> {
  console.log("h — placeholder, version 0");
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
