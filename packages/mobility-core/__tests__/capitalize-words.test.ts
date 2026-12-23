import { expect, it } from "vitest";
import { capitalizeWords } from "../src/capitalize-words.js";

it.each([
  ["charging station", "Charging Station"],
  ["crêpe", "Crêpe"],
  ["vélo'v métropole", "Vélo'v Métropole"],
  ["österreichische küche", "Österreichische Küche"],
  ["кофе с собой", "Кофе С Собой"],
  ["e-bike (24h)/car", "E-Bike (24h)/Car"],
  ["Rider's Club", "Rider's Club"],
  ["Müller’s nextbike GmbH", "Müller’s Nextbike GmbH"],
  ["a b c", "A B C"],
  ["", ""],
])("capitalises %j as %j", (text, expected) => {
  expect(capitalizeWords(text)).toBe(expected);
});
