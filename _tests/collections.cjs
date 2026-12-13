const assert = require("node:assert/strict");
const vm = require("node:vm");
const js = require("node:fs").readFileSync("frame-live.js", "utf8");
const part = (a,b) => js.slice(js.indexOf(a), js.indexOf(b,js.indexOf(a)));
const ctx = {scores: new Map()};
vm.runInNewContext(
  part("  function displayScore", "  function scoreText") +
  part("  function matchesLibrary", "  // Load missing metadata"), ctx
);

const limits = {yearFrom:2000, yearTo:2005, rating:8, runtime:120};
const film = {id:-1, tmdbId:1, year:"2000", rating:8, ratingSource:"IMDb", runtime:120};
const match = changes => ctx.matchesLibrary({...film,...changes}, limits);
assert(match({}));
assert(match({year:2005}));
for (const year of ["",1999,2006]) assert(!match({year}));
for (const runtime of [null,0,121]) assert(!match({runtime}));
assert(!match({rating:7.9}));
assert(!match({rating:9,ratingSource:"TMDB"}));
assert(ctx.matchesLibrary({}, {runtime:999, rating:0}));
ctx.scores.set(-1, {rating:8.2,expires:Date.now()+10000});
assert(match({rating:null,ratingSource:"TMDB"}));
console.log("Passed list rating source, runtime, missing values and year bounds");
