import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  DEFAULT_CALIBRATION_TIERS,
  DemoNarrator,
  DemoReport,
  DemoTimeline,
  SKILL_PROFILES,
  buildPlaytestConfigUrl,
  createSeededRng,
  createStagnationWatchdog,
  getDifficultyMeta,
  installDemoCursor,
  startStaticServer,
  summarizePlaytestTrials,
  writePlaytestArtifacts,
  type PlaytestConfigSnapshot,
  type PlaytestLiveMetrics,
  type PlaytestTrialRecord,
  type SkillProfileName,
  type TrialOutcome,
} from "@cognotik/e2e-demo-kit";
import { DEMO_ROOT, harness, showIntroSplash, showOutroSplash } from "../fixtures/demoHarness.ts";

const PLAYTEST_DIR = path.join(DEMO_ROOT, "playtest");
const TRIALS_PER_TIER = Math.max(
  1,
  Number.parseInt(process.env.PLAYTEST_TRIALS ?? "3", 10) || 3,
);
const TIERS = (process.env.PLAYTEST_TIERS ?? DEFAULT_CALIBRATION_TIERS.join(","))
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const MAX_TRIAL_MS = Math.max(
  6_000,
  Number.parseInt(process.env.PLAYTEST_MAX_TRIAL_MS ?? "14000", 10) || 14_000,
);

const NARRATION = {
  intro:
    "Welcome to the Chromatic Balls difficulty calibration report. A fair Playwright bot plays using real pointer slingshot drags, flipper taps, reaction latency, and aim jitter.",
  grade3:
    "At Grade 3, full multi-bounce aim guides, wider pockets, and forgiving cup capture speeds help an average player score cleanly.",
  normal:
    "At Grade 10 Normal, standard cup capture speed, rail restitution, and short aim preview set the tabletop baseline.",
  insane:
    "At Insane difficulty, minimal aim preview, tighter pockets, steeper slopes, and lively bumpers test precision cue control.",
  outro:
    "All trial statistics, difficulty curves, and clickable configuration links are captured in the companion HTML report.",
} as const;

interface BallsVisibleState {
  worldWidth: number;
  worldHeight: number;
  canvasRect: { x: number; y: number; width: number; height: number };
  turnPhase: string;
  cueBall: {
    x: number;
    y: number;
    vx: number;
    vy: number;
    active: boolean;
    screen: { x: number; y: number };
  };
  cup: { x: number; y: number; radius: number; screen: { x: number; y: number } } | null;
  pins: Array<{ x: number; y: number }>;
  balls: Array<{ x: number; y: number }>;
  hasFlippers: boolean;
  aimLength: number;
}

/**
 * Fair human-like Chromatic Balls player:
 * - Reads ONLY visible cue ball, cup, pins, and object balls via window.__cognotikPlaytest.
 * - Aims by dragging the pointer backward from the cue ball's screen position (real slingshot input).
 * - Adds deterministic angular & power jitter scaled by SKILL_PROFILES[skill].jitter & aimLength.
 * - Pulses flippers (KeyA/KeyD) during active rallies when flippers are present.
 */
async function runBallsTrial(
  page: Page,
  appUrl: string,
  difficultyId: string,
  seed: string,
  skill: SkillProfileName,
  options?: { maxMs?: number; captureMid?: (label: string) => Promise<void> },
): Promise<PlaytestTrialRecord> {
  const profile = SKILL_PROFILES[skill];
  const rng = createSeededRng(`${difficultyId}:${seed}:${skill}`);
  const maxMs = options?.maxMs ?? MAX_TRIAL_MS;
  const queryUrl = buildPlaytestConfigUrl(appUrl, {
    difficultyId,
    seed,
    extraParams: { mode: "circuit", table: 1, camera: "overhead" },
  });

  await page.goto(queryUrl, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean((window as any).__cognotikPlaytest), { timeout: 20_000 });

  // Click Start / Play button on title overlay
  const startBtn = page.locator("#btn-primary");
  if (await startBtn.isVisible().catch(() => false)) {
    await startBtn.click().catch(() => {});
  }
  await page.waitForTimeout(200);

  const watchdog = createStagnationWatchdog({
    maxStagnantMs: 8_000,
    maxTotalMs: maxMs,
  });

  let outcome: TrialOutcome = "timeout";
  let capturedMid = false;
  let lastShotAt = 0;

  while (true) {
    const snap = await page.evaluate(() => {
      const pt = (window as any).__cognotikPlaytest;
      if (!pt) return null;
      return {
        phase: pt.getPhase() as string,
        metrics: pt.getMetrics() as PlaytestLiveMetrics,
        visible: pt.getVisibleState() as BallsVisibleState,
      };
    });
    if (!snap) break;

    if (snap.phase === "won") {
      outcome = "won";
      break;
    }
    if (snap.phase === "lost") {
      outcome = "lost";
      break;
    }

    const now = Date.now();
    const v = snap.visible;
    if (v.turnPhase === "aim" && now - lastShotAt >= Math.max(profile.reactionMs + 220, 480)) {
      // Pick visible target: prefer standing pins/balls first on early shot, otherwise cup
      const target =
        v.pins.length > 0 && rng() < 0.45
          ? v.pins[Math.floor(rng() * v.pins.length)]
          : v.cup
            ? { x: v.cup.x, y: v.cup.y }
            : v.balls[0] || { x: v.worldWidth * 0.75, y: v.worldHeight * 0.5 };

      const dx = target.x - v.cueBall.x;
      const dy = target.y - v.cueBall.y;
      const dist = Math.hypot(dx, dy) || 1;
      const aimHelp = Math.max(0, Math.min(1, v.aimLength / 620));
      const angleJitter = (rng() - 0.5) * 2 * profile.jitter * (0.45 + (1 - aimHelp) * 1.4);
      const angle = Math.atan2(dy, dx) + angleJitter;

      const desiredPull = Math.max(55, Math.min(170, dist * (0.28 + (rng() - 0.5) * 0.14 * profile.jitter)));
      const startX = Math.max(
        v.canvasRect.x + 12,
        Math.min(v.canvasRect.x + v.canvasRect.width - 12, v.cueBall.screen.x),
      );
      const startY = Math.max(
        v.canvasRect.y + 12,
        Math.min(v.canvasRect.y + v.canvasRect.height - 12, v.cueBall.screen.y),
      );
      // Slingshot drags opposite the desired launch vector
      const pullX = Math.max(
        v.canvasRect.x + 10,
        Math.min(v.canvasRect.x + v.canvasRect.width - 10, startX - Math.cos(angle) * desiredPull),
      );
      const pullY = Math.max(
        v.canvasRect.y + 10,
        Math.min(v.canvasRect.y + v.canvasRect.height - 10, startY - Math.sin(angle) * desiredPull),
      );

      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(pullX, pullY, { steps: 5 });
      await page.waitForTimeout(Math.min(140, Math.round(profile.reactionMs * 0.45)));
      await page.mouse.up();
      lastShotAt = Date.now();
    } else if (v.turnPhase === "rally" && v.hasFlippers && rng() < 0.35) {
      const key = rng() < 0.5 ? "KeyA" : "KeyD";
      await page.keyboard.down(key);
      await page.waitForTimeout(70);
      await page.keyboard.up(key);
    }

    if (!capturedMid && options?.captureMid && watchdog.elapsedMs() >= Math.min(3000, maxMs * 0.45)) {
      capturedMid = true;
      await options.captureMid(`${difficultyId} (${seed})`);
    }

    const fp = `${snap.metrics.score}:${snap.metrics.moves}:${Math.round(v.cueBall.x)}:${Math.round(v.cueBall.y)}:${v.turnPhase}`;
    const status = watchdog.tick(fp);
    if (status !== "ok") {
      outcome = status;
      break;
    }

    await page.waitForTimeout(75);
  }

  const finalSnap = await page.evaluate(() => {
    const pt = (window as any).__cognotikPlaytest;
    return {
      cfg: pt.getConfig() as PlaytestConfigSnapshot,
      metrics: pt.getMetrics() as PlaytestLiveMetrics,
    };
  });

  return {
    gameId: "chromatic-balls",
    difficultyId,
    difficultyRank: getDifficultyMeta(difficultyId).rank,
    levelOrMode: finalSnap.cfg.levelOrMode ?? "circuit-T1",
    seed,
    skillProfile: skill,
    outcome,
    score: finalSnap.metrics.score,
    elapsedMs: Math.max(finalSnap.metrics.elapsedMs, watchdog.elapsedMs()),
    moves: finalSnap.metrics.moves ?? 0,
    progress: finalSnap.metrics.progress ?? 0,
    mistakes: finalSnap.metrics.mistakes ?? 0,
    configUrl: buildPlaytestConfigUrl("../../index.html", {
      difficultyId,
      seed,
    }),
    params: finalSnap.cfg.params,
    custom: finalSnap.metrics.custom,
    timestamp: new Date().toISOString(),
  };
}

test.describe("Chromatic Balls — Fair Playtest & Difficulty Calibration", () => {
  test("runs multi-seed difficulty benchmark and builds narrated HTML analysis report", async ({
    page,
  }) => {
    test.setTimeout(420_000);
    const server = await (harness.config.startServer
      ? harness.config.startServer()
      : startStaticServer({
          rootDir: harness.config.repoRoot,
          ...(harness.config.server ?? {}),
        }));

    const timeline = new DemoTimeline({
      slug: "playtest",
      title: "Chromatic Balls — Difficulty Playtest & Calibration",
    });
    const report = new DemoReport({
      demoDir: PLAYTEST_DIR,
      demoRoot: DEMO_ROOT,
      slug: "playtest",
      title: "Chromatic Balls — Difficulty Playtest & Calibration Report",
      projectName: "Chromatic Balls",
      tokensCssPath: harness.config.tokensCssPath,
      timeline,
    });
    const narrator = new DemoNarrator({
      demoDir: PLAYTEST_DIR,
      ...(harness.config.narrator ?? {}),
    });

    report.init();
    await installDemoCursor(page);
    await narrator.prerender(Object.values(NARRATION));
    narrator.start();

    const trials: PlaytestTrialRecord[] = [];

    try {
      await showIntroSplash(page, narrator, {
        badge: "Playtest Analysis",
        title: "Chromatic Balls",
        subtitle: "Fair Slingshot & Flipper Bot · Empirical Difficulty Calibration",
        commands: ["playtest:bench", "playtest:report"],
      });

      report.startSection("Empirical Benchmark Sweep");
      report.logNarration(NARRATION.intro);

      const showcaseTiers = new Set(["grade-3", "grade-10", "insane"]);
      for (const tier of TIERS) {
        for (let i = 0; i < TRIALS_PER_TIER; i += 1) {
          const seed = `cal-${String(i + 1).padStart(2, "0")}`;
          const isShowcase = i === 0 && showcaseTiers.has(tier);
          const rec = await runBallsTrial(page, server.url, tier, seed, "average", {
            captureMid: isShowcase
              ? async (label) => {
                  await report.capture(
                    page,
                    `mid-${tier}`,
                    `Live fair-bot tabletop rally at ${label}.`,
                  );
                }
              : undefined,
          });
          trials.push(rec);
        }
      }
      report.endSection("passed");

      report.startSection("Difficulty Contrast Showcase");
      for (const [tier, line] of [
        ["grade-3", NARRATION.grade3],
        ["grade-10", NARRATION.normal],
        ["insane", NARRATION.insane],
      ] as const) {
        report.logNarration(line);
        await narrator.speakDuring(page, line, async () => {
          await runBallsTrial(page, server.url, tier, "showcase-01", "average", {
            maxMs: narrator.enabled ? 7000 : 2500,
          });
        });
        await report.capture(
          page,
          `showcase-${tier}`,
          `End-of-clip state at ${getDifficultyMeta(tier).label}.`,
        );
      }
      report.endSection("passed");

      const summary = summarizePlaytestTrials(trials, {
        gameId: "chromatic-balls",
        gameTitle: "Chromatic Balls",
        archetype: "Real-Time Arcade / Physics",
        scoringMode: "endless-score",
        notes: [
          `Fair pointer-slingshot bot (average profile: ${SKILL_PROFILES.average.reactionMs}ms reaction latency, ${Math.round(SKILL_PROFILES.average.jitter * 100)}% base aim jitter scaled by aim guide length).`,
          `Tested ${TRIALS_PER_TIER} seeded trials across ${TIERS.length} difficulty tiers.`,
        ],
      });
      writePlaytestArtifacts(PLAYTEST_DIR, trials, summary);
      report.attachPlaytestSummary(summary);

      report.startSection("Calibration Summary");
      report.logNarration(NARRATION.outro);
      await narrator.say(page, NARRATION.outro);
      await showOutroSplash(page, narrator);
      report.endSection("passed");

      expect(trials.length).toBeGreaterThan(0);
    } finally {
      const video = page.video();
      await page.close().catch(() => {});
      const rawVideoPath = video ? await video.path().catch(() => undefined) : undefined;
      if (narrator.enabled && rawVideoPath) {
        const composed = narrator.composeVideo(rawVideoPath);
        if (composed) {
          report.setVideo(composed);
        }
      }
      report.write();
      await server.stop();
    }
  });
});
