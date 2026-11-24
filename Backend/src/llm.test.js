import assert from "node:assert/strict";
import test from "node:test";
import { buildProfile, extractJob, writeEmail } from "./llm.js";

const sampleEmailBody = `Hello,

I’m interested in the Backend Engineer position at Acme because it connects with my work as an AI & Automation Engineer at ProspectRoi AI. There, I built AI applications and API integrations using JavaScript and Node.js.

One project from my CV involved building API endpoints and validating incoming requests with Node.js. Its focus on reliable service integrations matches your team's backend responsibilities and gives me relevant, hands-on experience for the position.

I can contribute by helping Acme deliver reliable integrations and backend features. I’ve attached my CV with more details and would welcome the opportunity to discuss how my experience could support the team.

Best regards,
Adil Hayat`;

test("buildProfile captures CV experience, projects, and qualifications without embellishment", async () => {
  const originalFetch = globalThis.fetch;
  const cvText = "Alex Doe, Backend Developer. Built APIs with Node.js. BSc Computer Science.";
  let request;
  const profile = {
    name: "Alex Doe",
    experience: [{ title: "Backend Developer", company: null, dates: null, details: ["Built APIs with Node.js"] }],
    projects: [{ name: "API service", technologies: ["Node.js"], result: null }],
    qualifications: [{ name: "BSc Computer Science", institution: null, year: null }],
  };

  globalThis.fetch = async (_url, init) => {
    request = JSON.parse(init.body);
    return Response.json({ choices: [{ message: { content: JSON.stringify(profile) } }] });
  };

  try {
    assert.deepEqual(await buildProfile({ GROQ_API_KEY: "test", GROQ_MODEL: "test" }, cvText), profile);
    assert.match(request.messages[0].content, /"experience"/);
    assert.match(request.messages[0].content, /"projects"/);
    assert.match(request.messages[0].content, /"qualifications"/);
    assert.match(request.messages[0].content, /Never infer or embellish qualifications/);
    assert.equal(request.messages[1].content, cvText);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("extractJob keeps responsibilities and technologies for email personalization", async () => {
  const originalFetch = globalThis.fetch;
  const posting = "Build APIs with Node.js and work with the product team. ".repeat(250);
  let request;
  const extracted = {
    role: "Backend Engineer",
    company: "Acme",
    responsibilities: ["Build APIs", "Work with the product team"],
    technologies: ["Node.js"],
  };

  globalThis.fetch = async (_url, init) => {
    request = JSON.parse(init.body);
    return Response.json({ choices: [{ message: { content: JSON.stringify(extracted) } }] });
  };

  try {
    assert.deepEqual(await extractJob({ GROQ_API_KEY: "test", GROQ_MODEL: "test" }, posting), extracted);
    assert.match(request.messages[0].content, /responsibilities/);
    assert.match(request.messages[0].content, /technologies/);
    assert.equal(request.messages[1].content, posting);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("writeEmail humanizes a tailored CV- and job-based draft before returning it", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  const jobDescription = "Acme is hiring a Backend Engineer to build Node.js services and reliable API integrations.";
  const generated = {
    subject: "Application: Backend Engineer at Acme",
    body: sampleEmailBody,
  };
  const finalBody = sampleEmailBody;

  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    const content = requests.length === 1 ? generated : { body: finalBody };
    return Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
  };

  try {
    const result = await writeEmail({ GROQ_API_KEY: "test", GROQ_MODEL: "test" }, {
      profile: {
        name: "Adil Hayat",
        skills: ["JavaScript"],
        experience: [{
          title: "AI & Automation Engineer",
          company: "ProspectRoi AI",
          details: ["Built AI applications", "Created automation workflows", "Integrated APIs", "Developed LLM-based solutions"],
        }],
        projects: [{ name: "API project", technologies: ["Node.js"], details: ["Built API endpoints", "Validated incoming requests"] }],
        qualifications: [{ name: "BSc Computer Science" }],
        highlights: [{ title: "API project", result: "Built API services" }],
      },
      job: {
        role: "Backend Engineer",
        company: "Acme",
        responsibilities: ["Build services"],
        technologies: ["Node.js"],
        required_skills: ["JavaScript"],
      },
      jobDescription,
    });

    assert.equal(requests.length, 2);
    assert.equal(result.subject, generated.subject);
    assert.equal(result.body, finalBody);
    const words = result.body.trim().split(/\s+/).length;
    assert.ok(words >= 90 && words <= 120);
    assert.match(requests[0].messages[0].content, /90-120 word body maximum/);
    assert.match(requests[0].messages[0].content, /ProspectRoi AI/);
    assert.match(requests[0].messages[0].content, /AI & Automation Engineer/);
    assert.equal(JSON.parse(requests[0].messages[1].content).job_description, jobDescription);
    assert.match(requests[0].messages[0].content, /Select 2-3 matching skills or technologies/);
    assert.match(requests[0].messages[0].content, /Start with "Hello,"/);
    assert.match(requests[0].messages[0].content, /one existing CV\s+project that best fits the job/);
    assert.match(requests[0].messages[0].content, /contribute to the company/);
    assert.match(requests[1].messages[0].content, /between 90 and 120 words maximum/);
    assert.match(requests[1].messages[1].content, /JavaScript/);
    assert.match(requests[1].messages[1].content, /Node.js/);
    assert.match(requests[1].messages[1].content, /API project/);
    assert.match(result.body, /Best regards,\nAdil Hayat$/);
    assert.match(result.body, /AI & Automation Engineer at ProspectRoi AI/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("writeEmail retries once when the humanized body is outside the word limit", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  const outputs = [
    { subject: "Application: Backend Engineer at Acme", body: sampleEmailBody },
    { body: "Hello,\n\nI’m interested.\n\nBest regards,\nAdil Hayat" },
    { body: sampleEmailBody },
  ];

  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify(outputs[requests.length - 1]) } }] });
  };

  try {
    const result = await writeEmail({ GROQ_API_KEY: "test", GROQ_MODEL: "test" }, {
      profile: { name: "Adil Hayat", experience: [{ company: "ProspectRoi AI" }] },
      job: { role: "Backend Engineer", company: "Acme" },
    });

    assert.equal(requests.length, 3);
    assert.match(requests[2].messages[0].content, /90-120 words total/);
    assert.equal(result.body, sampleEmailBody);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
