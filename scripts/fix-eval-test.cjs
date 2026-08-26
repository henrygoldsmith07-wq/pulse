const fs = require("fs");
const p = "tests/recommendation-evaluation.test.ts";
let s = fs.readFileSync(p, "utf8");
// Replace bare tracker constructors with registry-passing ones.
s = s.split("new RecommendationValueTracker()").join("new RecommendationValueTracker(undefined, undefined, pulse.registry)");
// Remove unused variable.
s = s.replace("    const noExpLearning = tracker.learningFor(recNoExp.id, [\"study.accuracy\"]);\n", "");
fs.writeFileSync(p, s);
console.log("fixed test constructors");
