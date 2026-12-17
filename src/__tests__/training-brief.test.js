// The training brief: everything needed to write a programme, in one payload.
//
// Two things here are worth testing and the rest is field mapping.
//
// The first is what the brief says it does NOT know. A brief that quietly
// omits the assessments nobody has filled in reads as a complete picture of a
// client, and whoever designs against it — a trainer, or a model handed this
// as context — will treat silence as "nothing to worry about".
//
// The second is the JSONB. These columns hold three different shapes depending
// on which screen wrote them, and getting one wrong does not throw: it returns
// an empty list, and an empty list of injuries looks exactly like a healthy
// client. Every fixture below is a shape copied from the live database.

const { buildBrief, ageFrom, labelsFrom, mobilityFindings, SECTIONS } = require('../modules/pt-os/training-brief');

const CLIENT = { id: 'c-1', name: 'Ratnam Yadav', gender: 'male', dob: '1998-04-12', goal: 'muscle_gain' };

/** Real body_regions from the live mobility assessment. */
const REGIONS = [
  { pain: true, score: 3, region: 'Neck', restriction: true },
  { pain: true, score: 3, region: 'Shoulders', restriction: false },
  { pain: false, score: 3, region: 'Thoracic Spine', restriction: false },
  { pain: false, score: 3, region: 'Hip', restriction: false },
];

/** Real past_history from the live PAR-Q: booleans, plus a free-text field. */
const PAST_HISTORY = {
  copd: false, asthma: false, back_pain: true, knee_pain: false,
  occupation: 'Student', surgeries: false,
};

describe('what the brief admits it does not know', () => {
  it('names every missing section rather than leaving it out', () => {
    const brief = buildBrief({ client: CLIENT });
    expect(brief.missing.sort()).toEqual([...SECTIONS].sort());
    expect(brief.completeness_pct).toBe(0);
  });

  it('marks a section absent rather than empty', () => {
    // { present: false } and { present: true, issues: [] } mean opposite
    // things — "nobody has asked" versus "asked, and nothing found".
    const brief = buildBrief({ client: CLIENT });
    expect(brief.sections.readiness).toEqual({ present: false });
    expect(brief.sections.limitations.present).toBe(false);
  });

  it('counts completeness from the sections actually filled', () => {
    const brief = buildBrief({
      client: CLIENT,
      parq: { assessment_date: '2026-07-01', risk_level: 'low' },
      lifestyle: { assessment_date: '2026-07-02', sleep_duration_hours: 6 },
    });
    expect(brief.missing).not.toContain('readiness');
    expect(brief.missing).not.toContain('lifestyle');
    expect(brief.completeness_pct).toBe(Math.round((2 / SECTIONS.length) * 100));
  });

  it('every section carries the date it was measured', () => {
    // A brief is read months after the assessments were taken. A capacity
    // score from last March is not the same claim as one from last week, and
    // the number alone cannot say which it is.
    const brief = buildBrief({
      client: CLIENT,
      assessment: { assessment_date: '2026-03-14', weight: 72, overall_fitness_score: 61 },
    });
    expect(brief.sections.body.as_of).toBe('2026-03-14');
    expect(brief.sections.capacity.as_of).toBe('2026-03-14');

    // pg returns DATE as a JS Date at local midnight. Formatting it as UTC
    // moved every studio-local date one day earlier.
    const dated = buildBrief({
      client: CLIENT,
      assessment: { assessment_date: new Date(2026, 2, 14), weight: 72 },
    });
    expect(dated.sections.body.as_of).toBe('2026-03-14');
  });
});

describe('mobility findings', () => {
  it('reports only the regions with pain or restriction', () => {
    const out = mobilityFindings(REGIONS);
    expect(out.map((r) => r.region)).toEqual(['Neck', 'Shoulders']);
  });

  it('keeps pain and restriction apart', () => {
    // They call for different changes: a restricted joint needs the movement
    // regressed, a painful one needs it removed and looked at.
    const [neck, shoulders] = mobilityFindings(REGIONS);
    expect(neck).toMatchObject({ pain: true, restriction: true });
    expect(shoulders).toMatchObject({ pain: true, restriction: false });
  });

  it('does NOT lose a restricted region to the generic label reader', () => {
    // This is the bug this function exists for. body_regions is an array of
    // objects with no `label` or `name`, so the generic reader returned an
    // empty list and a client with a restricted, painful neck reported no
    // restrictions at all. Found against live data.
    expect(mobilityFindings(REGIONS)).not.toHaveLength(0);
  });

  it('does not report a healthy joint as a finding', () => {
    // The other half: labelsFrom now falls back to `region`, which would list
    // every joint tested — including the clean ones — as a problem.
    expect(mobilityFindings(REGIONS).map((r) => r.region)).not.toContain('Hip');
    expect(labelsFrom(REGIONS)).toContain('Hip');   // why the two differ
  });

  it('survives a shape it has never seen', () => {
    expect(mobilityFindings(null)).toEqual([]);
    expect(mobilityFindings({ not: 'an array' })).toEqual([]);
    expect(mobilityFindings('[]')).toEqual([]);
  });
});

describe('PAR-Q history', () => {
  it('reports a flagged condition', () => {
    expect(labelsFrom(PAST_HISTORY)).toContain('back pain');
  });

  it('does not report the client\'s job as a medical condition', () => {
    // past_history mixes booleans with a free-text `occupation`. A truthiness
    // test puts "Student" in a list of health conditions.
    expect(labelsFrom(PAST_HISTORY)).not.toContain('occupation');
    expect(labelsFrom(PAST_HISTORY)).toEqual(['back pain']);
  });

  it('reads a plain array of issue names', () => {
    // The posture screen writes this shape.
    expect(labelsFrom(['Anterior Pelvic Tilt'])).toEqual(['Anterior Pelvic Tilt']);
  });

  it('reads JSONB that arrived as a string', () => {
    expect(labelsFrom('["Poor Diet","Office Work"]')).toEqual(['Poor Diet', 'Office Work']);
  });
});

describe('limitations', () => {
  it('is present when only a free-text injury exists', () => {
    // The one place an injury nobody ran an assessment for gets recorded. If
    // this needed a posture assessment to show, the note would never surface.
    const brief = buildBrief({ client: { ...CLIENT, injuries: 'Left rotator cuff, 2024' } });
    expect(brief.sections.limitations.present).toBe(true);
    expect(brief.sections.limitations.injuries).toBe('Left rotator cuff, 2024');
  });

  it('wires mobility through the findings reader, not the generic one', () => {
    // Tested through buildBrief, not against mobilityFindings directly. The
    // original defect was in the WIRING — the reader was correct and the call
    // site passed body_regions to labelsFrom — so a test that only exercised
    // the function passed while the brief still dropped every restriction.
    const brief = buildBrief({
      client: CLIENT,
      mobility: { assessment_date: '2026-07-01', mobility_category: 'fair', body_regions: REGIONS },
    });
    const { findings } = brief.sections.limitations.mobility;
    expect(findings).toEqual([
      { region: 'Neck', pain: true, restriction: true, score: 3 },
      { region: 'Shoulders', pain: true, restriction: false, score: 3 },
    ]);
  });

  it('merges posture issues from all three views', () => {
    const brief = buildBrief({
      client: CLIENT,
      posture: { assessment_date: '2026-07-01', front_issues: ['Uneven Shoulders'], side_issues: null, back_issues: ['Anterior Pelvic Tilt'] },
    });
    expect(brief.sections.limitations.posture.issues).toEqual(['Uneven Shoulders', 'Anterior Pelvic Tilt']);
  });
});

describe('history', () => {
  it('counts attendance from the log, not the plan', () => {
    // progress_pct is maintained on the assignment and can drift; what was
    // performed is what the sessions say.
    const brief = buildBrief({
      client: CLIENT,
      assignment: { plan_id: 'p-1', plan_name: 'Full Body', start_date: '2026-07-01', duration_weeks: 4, planned_days_count: 3, progress_pct: 90 },
      recentSessions: [{ status: 'completed' }, { status: 'completed' }, { status: 'in_progress' }],
    });
    expect(brief.sections.history.completed_last_4_weeks).toBe(2);
    expect(brief.sections.history.sessions_last_4_weeks).toBe(3);
  });
});

describe('anthropometric norm labels', () => {
  it('carries the stored classifications with their measurements', () => {
    const brief = buildBrief({
      client: CLIENT,
      assessment: {
        assessment_date: '2026-07-01', weight: 80, height_cm: 175, bmi: 26.1,
        bmi_category: 'Obese', waist_cm: 92, waist_iliac_cm: 95,
        waist_risk: 'Above low-risk threshold',
        waist_hip_ratio: 0.98, whr_risk: 'Above low-risk threshold',
      },
    });
    expect(brief.sections.body).toMatchObject({
      bmi_category: 'Obese',
      waist_iliac_cm: 95,
      waist_risk: 'Above low-risk threshold',
      whr_risk: 'Above low-risk threshold',
    });
  });

  it('leaves a legacy row unclassified rather than guessing', () => {
    const brief = buildBrief({
      client: CLIENT,
      assessment: { assessment_date: '2026-07-01', weight: 80, height_cm: 175, bmi: 26.1 },
    });
    expect(brief.sections.body.bmi_category).toBeNull();
    expect(brief.sections.body.waist_risk).toBeNull();
    expect(brief.sections.body.whr_risk).toBeNull();
  });
});

describe('K11 strength percentiles', () => {
  it('carries the category and both stored percentiles', () => {
    const brief = buildBrief({
      client: CLIENT,
      assessment: {
        assessment_date: '2026-07-01',
        overall_max: 100,
        strength_score_computed: 80,
        strength_category: 'Above Average',
        strength_test_data: JSON.stringify({
          test1: { k11_percentile: 80, k11_age_band: '30-39', strength_ratio: 1.17 },
          test2: { k11_percentile: 30 },
        }),
      },
    });
    expect(brief.sections.capacity.strength).toEqual({
      score: 80, category: 'Above Average', percentile: 80, percentile_2: 30, max: 15,
    });
  });

  it('leaves a legacy row without percentiles rather than re-deriving them', () => {
    const brief = buildBrief({
      client: CLIENT,
      assessment: { assessment_date: '2026-07-01', strength_category: 'Average' },
    });
    expect(brief.sections.capacity.strength).toEqual({
      score: null, category: 'Average', percentile: null, percentile_2: null, max: 15,
    });
  });
});

describe('100-point capacity scales', () => {
  it('carries each step maximum so the points can be read against it', () => {
    const brief = buildBrief({
      client: CLIENT,
      assessment: {
        assessment_date: '2026-07-01',
        scoring_formula_version: 2,
        cardio_score_computed: 13,
        strength_score_computed: 7.5,
        endurance_score_computed: 6,
        mobility_score_computed: 12,
        bp_points: 7,
        bp_category: 'Elevated',
        anthropometric_points: 8.5,
        body_composition_score: 12,
        overall_fitness_score: 78,
        overall_max: 100,
      },
    });
    expect(brief.sections.capacity.bp).toMatchObject({ score: 7, category: 'Elevated', max: 10 });
    expect(brief.sections.capacity.anthropometric).toMatchObject({ score: 8.5, max: 10 });
    expect(brief.sections.capacity.bodyComposition).toMatchObject({ score: 12, max: 15 });
    expect(brief.sections.capacity.strength).toMatchObject({ score: 7.5, max: 15 });
    expect(brief.sections.capacity.cardio).toMatchObject({ score: 13, max: 20 });
    expect(brief.sections.capacity.endurance).toMatchObject({ score: 6, max: 15 });
    expect(brief.sections.capacity.flexibility).toMatchObject({ score: 12, max: 15 });
    expect(brief.sections.capacity.overall).toBe(78);
  });

  it('withholds the numbers of a v1 row and keeps its stored categories', () => {
    // v1 stored 0-100 component averages with no denominator; 55 is not 55 of
    // 15 strength points, so only the classification is carried.
    const brief = buildBrief({
      client: CLIENT,
      assessment: {
        assessment_date: '2026-10-19',
        scoring_formula_version: 1,
        strength_score_computed: 55,
        cardio_score_computed: 20,
        endurance_score_computed: 20,
        overall_fitness_score: 38,
        strength_category: 'Below Supported Range',
        cardio_category: 'Poor',
      },
    });
    expect(brief.sections.capacity.overall).toBeNull();
    expect(brief.sections.capacity.bp.score).toBeNull();
    expect(brief.sections.capacity.anthropometric.score).toBeNull();
    expect(brief.sections.capacity.bodyComposition.score).toBeNull();
    expect(brief.sections.capacity.strength).toMatchObject({ score: null, category: 'Below Supported Range', max: 15 });
    expect(brief.sections.capacity.cardio).toMatchObject({ score: null, category: 'Poor', max: 20 });
    expect(brief.sections.capacity.endurance.score).toBeNull();
  });
});

describe('training experience has one owner', () => {
  // Enrollment writes pt_clients.workout_experience_level. The Lifestyle
  // assessment still carries an old copy of the column, and the brief read
  // that copy — so a client enrolled as advanced was described to the
  // programme writer as beginner.
  const lifestyle = {
    assessment_date: '2026-07-01', sleep_duration_hours: 7,
    workout_experience_level: 'beginner',
  };

  it('reads experience from the client record, not the legacy lifestyle row', () => {
    const brief = buildBrief({
      client: { ...CLIENT, workout_experience_level: 'advanced' },
      lifestyle,
    });
    expect(brief.sections.lifestyle.experience_level).toBe('advanced');
  });

  it('does not fall back to the legacy copy when the client has none', () => {
    const brief = buildBrief({ client: CLIENT, lifestyle });
    expect(brief.sections.lifestyle.experience_level).toBeNull();
  });
});

describe('lifestyle mental-health facts', () => {
  it('carries the mental-health and stress-management answers', () => {
    const brief = buildBrief({
      client: CLIENT,
      lifestyle: {
        assessment_date: '2026-07-01',
        mental_health_perception: 7,
        stress_management_techniques: ['exercise', 'therapy'],
      },
    });
    expect(brief.sections.lifestyle.mental_health_perception).toBe(7);
    expect(brief.sections.lifestyle.stress_management_techniques).toEqual(['exercise', 'therapy']);
  });

  it('collapses duplicate technique keys from a hand-edited row', () => {
    const brief = buildBrief({
      client: CLIENT,
      lifestyle: { assessment_date: '2026-07-01', stress_management_techniques: ['exercise', 'exercise', 'therapy'] },
    });
    expect(brief.sections.lifestyle.stress_management_techniques).toEqual(['exercise', 'therapy']);
  });
});

describe('ageFrom', () => {
  it('is null rather than NaN for a missing or unusable dob', () => {
    expect(ageFrom(null)).toBeNull();
    expect(ageFrom('not-a-date')).toBeNull();
  });

  it('rejects an impossible age instead of printing it', () => {
    expect(ageFrom('1750-01-01')).toBeNull();
  });
});

// ── The notes columns are not text ──────────────────────────────────────────
//
// This is the defect that took the pt-os segment to its error boundary in
// production. pt_parq_forms.trainer_notes and pt_lifestyle_assessments
// .coach_notes are JSONB OBJECTS — one field per prompt on the assessment
// screen — and the brief typed them as strings and passed them straight
// through. React throws on an object child, mid-render, which unwinds to the
// segment boundary: opening one client's brief took out Workout Plans,
// sessions and assessments with it.
//
// The empty case is the one that made it universal: an object whose every
// value is "" is still truthy, so it threw for every client whose PAR-Q had
// ever been opened, not only those with notes written.
describe('textFrom — free text out of columns that do not hold text', () => {
  const { textFrom } = require('../modules/pt-os/training-brief');

  // Copied verbatim from the live row for the client this was found on.
  const PARQ_NOTES = {
    posture: '', summary: '', precautions: '', observations: '',
    recommendations: '', contraindications: '', movement_limitations: '',
  };

  it('turns an all-empty notes object into null, not an object', () => {
    expect(textFrom(PARQ_NOTES)).toBeNull();
  });

  it('keeps what the trainer wrote, with the prompt it answers', () => {
    expect(textFrom({ ...PARQ_NOTES, movement_limitations: 'No overhead press' }))
      .toBe('Movement limitations: No overhead press');
  });

  it('keeps every answered prompt, in order', () => {
    expect(textFrom({ summary: 'Deconditioned', precautions: 'Watch the knee' }))
      .toBe('Summary: Deconditioned\nPrecautions: Watch the knee');
  });

  it('passes plain strings through, trimmed', () => {
    expect(textFrom('  needs a shoulder screen  ')).toBe('needs a shoulder screen');
    expect(textFrom('   ')).toBeNull();
  });

  it('reads a notes object that was stored as text', () => {
    expect(textFrom('{"summary":"Tight hips"}')).toBe('Summary: Tight hips');
  });

  it('never returns a non-string', () => {
    for (const v of [null, undefined, {}, [], [''], 0, false, { a: {} }, { a: [null] }]) {
      const out = textFrom(v);
      expect(out === null || typeof out === 'string').toBe(true);
    }
  });

  it('carries a whole brief without leaving an object in a text slot', () => {
    const brief = buildBrief({
      client: { ...CLIENT, injuries: null, notes: null },
      parq: { assessment_date: '2026-07-27', risk_level: 'low', trainer_notes: PARQ_NOTES },
      lifestyle: { assessment_date: '2026-07-27', coach_notes: { sleep: '', stress: '' } },
      goal: { created_at: '2026-07-27', goal_type: 'muscle_gain', goal_description: null },
    });
    for (const v of [
      brief.sections.readiness.notes,
      brief.sections.lifestyle.notes,
      brief.sections.goal.description,
      brief.client.notes,
    ]) {
      expect(v === null || typeof v === 'string').toBe(true);
    }
  });
});
