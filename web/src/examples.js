// The examples: CSV files from ../examples and ../../data, and points generated in SQL.
import breastCancer from "../examples/breast_cancer.csv?raw";
import iris from "../../data/iris.csv?raw";
import penguins from "../examples/penguins.csv?raw";
import weather from "../examples/weather.csv?raw";
import wine from "../examples/wine.csv?raw";
import { readCsv } from "./queries.js";

const table = (name, select = "") => `CREATE OR REPLACE TABLE input AS${select}\nFROM ${readCsv(name)}`;

/** Points in the square from 0 to 3; noise: share of points with the wrong class. */
const points = (n, isA, noise) => ({
  before: "SELECT setseed(0.42)", // the same points every time
  sql: `CREATE OR REPLACE TABLE input AS
WITH points AS MATERIALIZED (
    SELECT round(3 * random(), 3) AS x, round(3 * random(), 3) AS y${noise ? ", random() AS noise" : ""}
    FROM range(${n})
)
SELECT x, y, CASE WHEN ${noise ? `(${isA}) != (noise < ${noise})` : isA} THEN 'A' ELSE 'B' END AS class
FROM points`,
});

export const examples = [
  {
    id: "iris", group: "Real data", label: "Iris", depth: 5, file: "iris.csv", content: iris, sql: table("iris.csv", "\nSELECT * RENAME (Klasse AS species)"),
    about: "150 flowers of three species. The first split separates one species completely.",
    source: "Fisher 1936, UCI repository",
  },
  {
    id: "weather", group: "Real data", label: "Weather", depth: 5, file: "weather.csv", content: weather,
    sql: table("weather.csv", `
SELECT (outlook = 'sunny')::INTEGER AS sunny, (outlook = 'overcast')::INTEGER AS overcast,
       (outlook = 'rainy')::INTEGER AS rainy, temperature, humidity, windy, play`),
    about: "The textbook example with 14 days, small enough to check by hand. SQL turns the text column outlook into numbers.",
    source: "Quinlan, numeric version of Weka",
  },
  {
    id: "penguins", group: "Real data", label: "Penguins", depth: 5, file: "penguins.csv", content: penguins, sql: table("penguins.csv"),
    about: "344 penguins of three species, with text columns and missing values as in real files.",
    source: "Palmer Station LTER, palmerpenguins, CC0",
  },
  {
    id: "wine", group: "Real data", label: "Wine", depth: 5, file: "wine.csv", content: wine, sql: table("wine.csv"),
    about: "178 wines from three cultivars with 13 chemical measurements. The tree needs only five of them.",
    source: "Aeberhard and Forina, UCI repository, CC BY 4.0",
  },
  {
    id: "breast-cancer", group: "Real data", label: "Breast cancer", depth: 5, file: "breast_cancer.csv", content: breastCancer, sql: table("breast_cancer.csv"),
    about: "569 tumours with 30 measurements each. The query does not change with the number of features, only the list in its first part.",
    source: "Wolberg et al., UCI repository, CC BY 4.0",
  },
  {
    id: "xor", group: "Generated points", label: "XOR", depth: 6, ...points(600, "(x < 1.5) = (y < 1.5)"),
    about: "No single split helps, so the greedy search starts in the wrong place: 15 nodes where 7 would do.",
  },
  {
    id: "circle", group: "Generated points", label: "Circle", depth: 6, ...points(600, "(x - 1.5) ** 2 + (y - 1.5) ** 2 < 1"),
    about: "Splits are parallel to the axes, so the tree approximates the circle with boxes.",
  },
  {
    id: "diagonal", group: "Generated points", label: "Noisy diagonal", depth: 6, ...points(1000, "x + y > 3", 0.05),
    about: "5 % of the 1,000 points have the wrong class. Raise the depth to see the tree learn this noise.",
  },
];
