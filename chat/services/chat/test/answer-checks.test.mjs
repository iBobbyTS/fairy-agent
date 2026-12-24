import assert from "node:assert/strict";
import test from "node:test";
import { checkAnswer, collectAnswerEvidence } from "../dist/host/answer-checks.mjs";
import { project } from "../dist/host/projection.mjs";

const url = "https://example.org/policy";
const statement = `正式生效日期为 2030 年 5 月 3 日。[规则](${url})`;
const source = { url, snippet: "Effective date: May 4, 2030. PRIVATE" };
const meta = { sources: [source], truncated: false };
const opts = { busy: false, canStop: false, draft: null, interactions: [] };
const fixture = (error = false, tool = "web_search") => [
  ["turn/start", { turn: 1 }],
  ["user/message", { source:{kind:"user"}, content:[{type:"text",text:"When?"}] }],
  ["tool/call", { name:tool, callId:"c", arguments:"{}" }],
  ["tool/result", { meta, message:{source:{callId:"c"}, content:[],isError:error} }],
  ["assistant/message", {message:{content:[{type:"text",text:statement}]}}],
  ["turn/end", {reason:{kind:"completed"}}],
].map(([type,data],seq) => ({seq,type,data,time:seq}));

test("only completed answers use successful same-turn source metadata, without exposing source text", () => {
  const events = fixture();
  const answer = log => project(log,opts).rows.filter(r=>r.role==="assistant").at(-1);
  const row = answer(events);
  assert.equal(row.text,statement);
  assert.deepEqual(row.checks,[{kind:"date",actual:"2030-05-03",expected:"2030-05-04",line:1}]);
  assert.ok(!JSON.stringify(project(events,opts)).includes("PRIVATE"));
  assert.equal(answer(events.slice(0,-1)).checks,undefined);
  assert.equal(answer(fixture(true)).checks,undefined);
  assert.equal(answer(fixture(false,"run_python")).checks,undefined);
  assert.equal(answer([...events,...fixture().filter((_,i)=>![2,3].includes(i))].map((x,seq)=>({...x,seq}))).checks,undefined);
});

test("dates require matching link, unique evidence, an explicit effective date and a valid calendar day", () => {
  const evidence=new Map();
  const collect = (statusCode,body) => collectAnswerEvidence(evidence,"web_fetch",{statusCode,url},()=>body);
  collect(404,source.snippet);collect(200,"Published: May 4, 2030.");
  assert.equal(evidence.size,0);
  collect(200,source.snippet);
  for(const text of [statement.replace("3 日","4 日"),statement.replace("3 日","45 日"),statement.replace(url,url+"?region=other"),
    statement.replace("正式生效日期","发布日期"),"预计"+statement,statement+`[另](${url})`]) assert.deepEqual(checkAnswer(text,evidence),[]);
  assert.equal(checkAnswer(statement,evidence).length,1);
  collect(200,"生效日期：2030年5月6日。");
  assert.deepEqual(checkAnswer(statement,evidence),[]);
});

test("recompute standalone numbers, allow rounding, skip copied examples, code and uncertain units", () => {
  const check=text=>checkAnswer(text,new Map());
  assert.deepEqual(check("Result:\n12 × 8 = 84"),[{kind:"calculation",line:2,actual:"84",expected:"96"}]);
  assert.equal(check("从 0.002 涨到 0.6，相差 30 倍")[0].expected,"300×");
  for(const text of ["12 × 8 = 96","1 / 3 = 0.33","10 ÷ 0 = 0","2 × 3 = 4 kg","> 2 × 3 = 2",
    "`2 * 2 = 0`","    2 * 2 = 0","```math\n2 × 3 = 1\n```","从 1 涨到 3，增长 2 倍"]) assert.deepEqual(check(text),[]);
  assert.equal(check("1 + 1 = 7\n".repeat(100)).length,3);
});

test("approximate ratios and unit costs flag material differences but skip discounts and multi-tier prices", () => {
  const check=text=>checkAnswer(text,new Map());
  assert.equal(check("从 0.01 涨到约 0.75（K=30 时差 8 倍）")[0].expected,"75×");
  const count = "单次 $3–$8，累计 10–50 次约 $30–$200";
  assert.equal(check(count)[0].expected,"$30–400");
  assert.deepEqual(check(count.replace("200","400")),[]);
  assert.deepEqual(check(count.replace("累计","折后")),[]);
  const input="租用单价 $1–4/小时。\n| 算力 | $30–75（30–60 小时） |";
  assert.equal(check(input)[0].expected,"$30–240");
  for(const value of [input.replace("75","240"),input.replace("算力","算力折扣"),input+" $2–7（2–3 小时） |", "```\n"+input+"\n```"]){
    assert.deepEqual(check(value),[]);
  }
});
