import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { homepageAssetResilience } from './scripts/homepage-asset-resilience.js';
import { noSessionStorage } from './scripts/no-session-storage.js';

export default defineConfig({ root: '.', base: './', plugins: [noSessionStorage(), homepageAssetResilience()], build: { outDir: 'dist', emptyOutDir: true, rollupOptions: { input: {
// generated-vite-input:2026-12-29-middle-school-consultation-five-questions:start
blog20261229MiddleSchoolConsultationFiveQuestions: resolve(import.meta.dirname, 'blog/2026-12-29-middle-school-consultation-five-questions/index.html'),
// generated-vite-input:2026-12-29-middle-school-consultation-five-questions:end

// generated-vite-input:2026-11-21-pre-middle-winter-math-basics:start
blog20261121PreMiddleWinterMathBasics: resolve(import.meta.dirname, 'blog/2026-11-21-pre-middle-winter-math-basics/index.html'),
// generated-vite-input:2026-11-21-pre-middle-winter-math-basics:end

// generated-vite-input:2026-09-27-math-learning-records:start
blog20260927MathLearningRecords: resolve(import.meta.dirname, 'blog/2026-09-27-math-learning-records/index.html'),
// generated-vite-input:2026-09-27-math-learning-records:end

// generated-vite-input:2026-08-25-math-learning-observation:start
blog20260825MathLearningObservation: resolve(import.meta.dirname, 'blog/2026-08-25-math-learning-observation/index.html'),
// generated-vite-input:2026-08-25-math-learning-observation:end

// generated-vite-input:2026-08-26-decimal-multiplication-unit-sense:start
blog20260826DecimalMultiplicationUnitSense: resolve(import.meta.dirname, 'blog/2026-08-26-decimal-multiplication-unit-sense/index.html'),
// generated-vite-input:2026-08-26-decimal-multiplication-unit-sense:end

// generated-vite-input:2026-08-27-math-error-note-retry-date:start
blog20260827MathErrorNoteRetryDate: resolve(import.meta.dirname, 'blog/2026-08-27-math-error-note-retry-date/index.html'),
// generated-vite-input:2026-08-27-math-error-note-retry-date:end

// generated-vite-input:2026-08-31-math-workbook-retry-routine:start
blog20260831MathWorkbookRetryRoutine: resolve(import.meta.dirname, 'blog/2026-08-31-math-workbook-retry-routine/index.html'),
// generated-vite-input:2026-08-31-math-workbook-retry-routine:end

// generated-vite-input:2026-09-02-math-question-before-answer:start
blog20260902MathQuestionBeforeAnswer: resolve(import.meta.dirname, 'blog/2026-09-02-math-question-before-answer/index.html'),
// generated-vite-input:2026-09-02-math-question-before-answer:end

// generated-vite-input:2026-09-03-ratio-percent-meaning-first-line:start
blog20260903RatioPercentMeaningFirstLine: resolve(import.meta.dirname, 'blog/2026-09-03-ratio-percent-meaning-first-line/index.html'),
// generated-vite-input:2026-09-03-ratio-percent-meaning-first-line:end

// generated-vite-input:2026-08-23-math-question-habit-before-answer:start
blog20260823MathQuestionHabitBeforeAnswer: resolve(import.meta.dirname, 'blog/2026-08-23-math-question-habit-before-answer/index.html'),
// generated-vite-input:2026-08-23-math-question-habit-before-answer:end

// generated-vite-input:2026-08-22-fraction-common-denominator-first-line:start
blog20260822FractionCommonDenominatorFirstLine: resolve(import.meta.dirname, 'blog/2026-08-22-fraction-common-denominator-first-line/index.html'),
// generated-vite-input:2026-08-22-fraction-common-denominator-first-line:end

// generated-vite-input:2026-08-21-math-learning-records:start
blog20260821MathLearningRecords: resolve(import.meta.dirname, 'blog/2026-08-21-math-learning-records/index.html'),
// generated-vite-input:2026-08-21-math-learning-records:end

// generated-vite-input:2026-08-16-math-advance-readiness:start
blog20260816MathAdvanceReadiness: resolve(import.meta.dirname, 'blog/2026-08-16-math-advance-readiness/index.html'),
// generated-vite-input:2026-08-16-math-advance-readiness:end

// generated-vite-input:2026-08-13-math-error-note:start
blog20260813MathErrorNote: resolve(import.meta.dirname, 'blog/2026-08-13-math-error-note/index.html'),
// generated-vite-input:2026-08-13-math-error-note:end

// generated-vite-input:2026-08-11-middle-school-geometry-study-check:start
blog20260811MiddleSchoolGeometryStudyCheck: resolve(import.meta.dirname, 'blog/2026-08-11-middle-school-geometry-study-check/index.html'),
// generated-vite-input:2026-08-11-middle-school-geometry-study-check:end

// generated-vite-input:2026-08-08-algebraic-expression-parentheses:start
blog20260808AlgebraicExpressionParentheses: resolve(import.meta.dirname, 'blog/2026-08-08-algebraic-expression-parentheses/index.html'),
// generated-vite-input:2026-08-08-algebraic-expression-parentheses:end

// generated-vite-input:daily-math-learning-records:start
blogDailyMathLearningRecords: resolve(import.meta.dirname, 'blog/daily-math-learning-records/index.html'),
// generated-vite-input:daily-math-learning-records:end
 main: resolve(import.meta.dirname, 'index.html'), tuition: resolve(import.meta.dirname, 'tuition/index.html'), consultation: resolve(import.meta.dirname, 'consultation/index.html'), consultationSchedule: resolve(import.meta.dirname, 'consultation-schedule/index.html'), student: resolve(import.meta.dirname, 'student/index.html'), admin: resolve(import.meta.dirname, 'admin/index.html'), tablet: resolve(import.meta.dirname, 'tablet/index.html'), kiosk: resolve(import.meta.dirname, 'kiosk/index.html'), makeup: resolve(import.meta.dirname, 'makeup/index.html'), plan: resolve(import.meta.dirname, 'plan/index.html'), report: resolve(import.meta.dirname, 'report/index.html'), blog: resolve(import.meta.dirname, 'blog/index.html'), blogChoosingAcademy: resolve(import.meta.dirname, 'blog/choosing-math-academy/index.html'), blogHomeworkRoutine: resolve(import.meta.dirname, 'blog/homework-routine-recovery/index.html') } } }, server: { port: 5173, open: true } });
