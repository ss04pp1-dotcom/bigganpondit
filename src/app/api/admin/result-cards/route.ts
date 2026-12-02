// /api/admin/result-cards — Official result card data for Admin & Director printing
import { getDb, getSetting } from "@/lib/db";
import { requireApiUser } from "@/lib/auth/guards";
import { handleError, ok } from "@/lib/api";
import {
  DEFAULT_ACADEMY_NAME,
  SETTING_ACADEMY_LOGO,
  SETTING_ACADEMY_NAME,
  cleanCardBgUrl,
  currentMonthDhaka,
  currentYearDhaka,
} from "@/lib/constants";
import {
  buildMonthlyClassSummary,
  buildMonthlyReport,
  buildStudentAnnualReport,
  getAllDirectorsList,
  getSubjectTeachersMap,
  getStudentMonthlyComments,
} from "@/lib/results/reports";
import { calculateRanking, computeFinalGpa } from "@/lib/results/engine";
import { gradeFromPercentage } from "@/lib/constants";

// ---------------------------------------------------------------- helpers
const BN_DIGITS = ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"];

function toBanglaNumber(n: number): string {
  return String(n).replace(/\d/g, (d) => BN_DIGITS[Number(d)]);
}

/** Proper Bangla ordinal: ১ম, ২য়, ৩য়, ৪র্থ, ৫ম, ৬ষ্ঠ, ১০ম, ১১শ, ২০তম … */
function banglaOrdinal(n: number | undefined | null): string {
  if (!Number.isInteger(n as number) || (n as number) <= 0) return "—";
  const v = n as number;
  const last = v % 10;
  const lastTwo = v % 100;
  let suffix: string;
  if (lastTwo >= 11 && lastTwo <= 19) suffix = "শ";
  else if (v === 10) suffix = "ম";
  else if (last === 0) suffix = "তম";
  else if (last === 2 || last === 3) suffix = "য়";
  else if (last === 4) suffix = "র্থ";
  else if (last === 6) suffix = "ষ্ঠ";
  else suffix = "ম";
  return toBanglaNumber(v) + suffix;
}

export async function GET(req: Request) {
  try {
    await requireApiUser(["ADMIN", "DIRECTOR"]);
    const db = await getDb();
    const url = new URL(req.url);

    const rawMode = url.searchParams.get("mode")?.toUpperCase();
    const mode = (rawMode === "ANNUAL" ? "ANNUAL" : rawMode === "MODEL" ? "MODEL" : "MONTHLY") as "MONTHLY" | "ANNUAL" | "MODEL";
    const className = url.searchParams.get("class") || "10";
    const requiresDiv = className === "9" || className === "10";
    const rawDiv = url.searchParams.get("division");
    const division = requiresDiv ? (rawDiv === "HUMANITIES" ? "HUMANITIES" : "SCIENCE") : null;

    const curYear = currentYearDhaka();
    const curMonth = currentMonthDhaka();
    const month = Number(url.searchParams.get("month")) || curMonth;
    const year = Number(url.searchParams.get("year")) || curYear;
    const rawStudentId = url.searchParams.get("studentId");
    const isAll = !rawStudentId || rawStudentId === "all";
    const targetStudentId = !isAll ? Number(rawStudentId) : null;

    // Academy Settings & Directors
    const academyName = await getSetting(SETTING_ACADEMY_NAME, DEFAULT_ACADEMY_NAME);
    const logoKey = await getSetting(SETTING_ACADEMY_LOGO, "");
    const logoUrl = logoKey ? `/api/files/${logoKey}` : null;
    const cardBgKey =
      (await getSetting("card_cover_bg_url", "")) || (await getSetting("card_bg_image_key", ""));
    const cardBgUrl = cleanCardBgUrl(cardBgKey);
    const publicationName = await getSetting("publication_name", "বিজ্ঞান পণ্ডিত প্রকাশনী");
    const publicationLogoKey = await getSetting("publication_logo_key", "");
    const publicationLogoUrl = publicationLogoKey ? `/api/files/${publicationLogoKey}` : null;
    const availableDirectors = await getAllDirectorsList(db);
    const teacherMap = await getSubjectTeachersMap(db);

    // Class row
    const classRow = await db
      .prepare("SELECT id FROM classes WHERE name = ?")
      .bind(className)
      .first<{ id: number }>();
    const classId = classRow?.id ?? 0;

    // Fetch students of this class
    // FIX: no .catch(() => null) — a DB error mid print-batch previously
    // produced a silent 200 with an EMPTY card list (or cards rendered as
    // "failed" with GPA 0). Errors now surface as a proper 500.
    const studentsRes = await db
      .prepare(
        `SELECT st.id, st.name, st.roll, st.division, st.section
         FROM students st
         JOIN classes c ON c.id = st.class_id
         WHERE c.name = ? AND (st.division IS NULL OR st.division = '' OR ? IS NULL OR ? = 'ALL' OR ? = '' OR st.division = ?)
         ORDER BY st.roll ASC`
      )
      .bind(className, division, division, division, division)
      .all<{ id: number; name: string; roll: number; division: string | null; section: string | null }>();

    const students = studentsRes?.results ?? [];

    // Filter students if single student is selected
    const studentsToProcess = targetStudentId
      ? students.filter((s) => s.id === targetStudentId)
      : students;

    // Cohort summary for monthly position calculation
    // FIX: official printed cards must only ever be built from PUBLISHED marks.
    let monthlySummary: any = null;
    if ((mode === "MONTHLY" || mode === "MODEL") && classId) {
      monthlySummary = await buildMonthlyClassSummary(db, {
        classId,
        division,
        month,
        year,
        subjectIds: null,
        mode,
        publishedOnly: true,
      });
    }

    const cards: Array<Record<string, unknown>> = [];

    // ---------------------------- ANNUAL precomputation (once) ----------------------------
    // FIX (was `ORDER BY s.sort_order` — the subjects table has no sort_order
    // column, so the query always threw and the .catch swallowed it, printing
    // annual cards with an EMPTY subject table).
    // One grouped query (published exams only, whole class) gives us:
    // per-student per-subject aggregates, real class-highest per subject and
    // a real class ranking for the annual position.
    const byStudent = new Map<number, Map<number, { name: string; isFourth: boolean; total: number; obtained: number }>>();
    const classHighestBySubject = new Map<number, number>();
    const annualPosition = new Map<number, number>();
    let annualTopStudent:
      | { totalMarks: number; totalObtained: number; grade: string; gpa: number }
      | undefined = undefined;

    if (mode === "ANNUAL" && classId) {
      const annualRows = (
        await db
          .prepare(
            `SELECT m.student_id, e.subject_id, s.name as subject_name, s.is_fourth_subject,
                    SUM(e.total_marks) as total_marks, SUM(m.obtained_marks) as obtained_marks
             FROM marks m
             JOIN exams e ON e.id = m.exam_id
             JOIN subjects s ON s.id = e.subject_id
             JOIN students st ON st.id = m.student_id
             WHERE st.class_id = ? AND e.year = ? AND COALESCE(e.is_published, 0) = 1
             GROUP BY m.student_id, e.subject_id`
          )
          .bind(classId, year)
          .all<{
            student_id: number;
            subject_id: number;
            subject_name: string;
            is_fourth_subject: number;
            total_marks: number;
            obtained_marks: number;
          }>()
      )?.results ?? [];

      const cohortIds = new Set(students.map((s) => s.id));

      for (const r of annualRows) {
        if (!cohortIds.has(r.student_id)) continue;
        let subjMap = byStudent.get(r.student_id);
        if (!subjMap) {
          subjMap = new Map();
          byStudent.set(r.student_id, subjMap);
        }
        subjMap.set(r.subject_id, {
          name: r.subject_name,
          isFourth: r.is_fourth_subject === 1,
          total: Number(r.total_marks) || 0,
          obtained: Number(r.obtained_marks) || 0,
        });

        const cur = classHighestBySubject.get(r.subject_id) ?? -1;
        const obtained = Number(r.obtained_marks) || 0;
        if (obtained > cur) classHighestBySubject.set(r.subject_id, obtained);
      }

      // annual ranking across the whole class (GPA desc, obtained desc, percentage desc, roll asc)
      const rankInput = students
        .filter((s) => (byStudent.get(s.id)?.size ?? 0) > 0)
        .map((s) => {
          const subjMap = byStudent.get(s.id)!;
          let total = 0;
          let obtained = 0;
          const gpaInputs: { gpa: number; isFourth: boolean }[] = [];
          for (const v of subjMap.values()) {
            total += v.total;
            obtained += v.obtained;
            const spct = v.total > 0 ? (v.obtained / v.total) * 100 : 0;
            gpaInputs.push({ gpa: gradeFromPercentage(spct).gpa, isFourth: v.isFourth });
          }
          const pct = total > 0 ? (obtained / total) * 100 : 0;
          const official = computeFinalGpa(gpaInputs, pct);
          return {
            studentId: s.id,
            roll: s.roll,
            name: s.name,
            totalMarks: total,
            totalObtained: obtained,
            percentage: pct,
            gpa: official.gpa,
            grade: official.grade,
          };
        });
      const rankOrder = calculateRanking(rankInput);
      rankOrder.forEach((r) => annualPosition.set(r.studentId, r.position));
      if (rankOrder.length > 0) {
        const top = rankOrder[0];
        annualTopStudent = {
          totalMarks: top.totalMarks,
          totalObtained: top.totalObtained,
          grade: top.grade,
          gpa: top.gpa,
        };
      }
    }

    for (const st of studentsToProcess) {
      if (mode === "MONTHLY" || mode === "MODEL") {
        const report = await buildMonthlyReport(db, {
          studentId: st.id,
          month,
          year,
          subjectIds: null,
          mode,
          publishedOnly: true,
        });

        const topEntry = monthlySummary?.entries?.find((e: any) => e.position === 1) || monthlySummary?.entries?.[0];
        const topStudent = topEntry ? {
          totalMarks: topEntry.totalMarks,
          totalObtained: topEntry.totalObtained,
          grade: topEntry.grade,
          gpa: topEntry.gpa,
        } : undefined;

        let totalStudentAbsences = 0;
        let totalStudentFails = 0;

        const officialSubjects = (report?.subjects ?? []).map((s) => {
          const t = teacherMap.get(s.subjectId);
          const exams = report?.examRowsBySubject?.get(s.subjectId) ?? [];
          let subAbsences = 0;
          let subFails = 0;

          if (exams.length > 0) {
            for (const e of exams) {
              const isAbsent = e.attendance === "ABSENT";
              if (isAbsent) {
                subAbsences++;
              }
            }
          } else {
            const fallbackAtt = (s as { attendance?: string }).attendance;
            if (fallbackAtt && fallbackAtt.startsWith("A")) {
              subAbsences += parseInt(fallbackAtt.substring(1), 10) || 1;
            }
          }

          // সম্পূর্ণ বিষয়ে সব পরীক্ষা মিলে যদি চূড়ান্ত গ্রেড F হয় (বাধ্যতামূলক বিষয়):
          // উপস্থিত বা অনুপস্থিত (A1) যে কারণেই বিষয়ে চূড়ান্ত গ্রেড F আসুক না কেন,
          // বিষয়টিতে ফেল হিসেবে ১টি ফেল জরিমানা (৫০৳) যুক্ত হবে (অনুপস্থিতির ২০৳ এর পাশাপাশি)।
          // আর যদি সামগ্রিক বিষয় মিলিয়ে পাস (A+, A, A-, B, C, D) করে, তবে বিষয়ে ফেল জরিমানা হবে না (subFails = 0)।
          if (s.grade === "F" && !s.isFourth) {
            subFails = 1;
          } else {
            subFails = 0;
          }

          totalStudentAbsences += subAbsences;
          totalStudentFails += subFails;

          const attendance = subAbsences > 0 ? (subAbsences === 1 ? "A1" : `A${subAbsences}`) : "P";

          return {
            subjectId: s.subjectId,
            subjectName: s.subjectName,
            teacherName: t?.name,
            teacherShortName: t?.shortName,
            totalMarks: s.totalMarks,
            classHighest: s.classHighest,
            obtained: s.obtained,
            grade: s.grade,
            gpa: s.gpa,
            isFourth: s.isFourth,
            attendance,
            failCount: subFails,
          };
        });

        const overall = report?.overall ?? {
          totalMarks: 0,
          classHighestTotal: 0,
          obtained: 0,
          grade: "F",
          gpa: 0,
          percentage: 0,
        };

        const position = monthlySummary
          ? monthlySummary.entries.find((e: any) => e.studentId === st.id)?.position
          : undefined;

        // Dynamic fine is computed authoritatively from the published exams on this card
        // (20৳ per absent exam + 50৳ per compulsory subject with overall grade F).
        // Only add manual OTHER_FINE items from the fee ledger so stale or cross-mode
        // auto-generated FAIL_FINE/ABSENT_FINE rows never override the card's actual pass/fail state.
        const feeRow = await db
          .prepare(
            `SELECT COALESCE(SUM(amount), 0) as fine_amount
             FROM fee_items
             WHERE student_id = ? AND month = ? AND (year = ? OR year IS NULL)
               AND category = 'OTHER_FINE'`
          )
          .bind(st.id, month, year)
          .first<{ fine_amount: number }>()
          .catch(() => null);

        const dynamicFine = (totalStudentAbsences * 20) + (totalStudentFails * 50);
        const otherFine = Number(feeRow?.fine_amount || 0);
        const finalFine = dynamicFine + otherFine;

        const teacherRemarks = await getStudentMonthlyComments(db, {
          studentId: st.id,
          month,
          year,
          mode,
        });

        const isMonthlyFailed = totalStudentFails > 0 || officialSubjects.some((s) => s.grade === "F" && !s.isFourth) || overall.grade === "F";

        cards.push({
          student: {
            id: st.id,
            name: st.name,
            roll: st.roll,
            className,
            division: st.division,
            section: st.section,
          },
          subjects: officialSubjects,
          overall,
          // যদি ফেল করে তবে রেজাল্ট কার্ডে কোনো অবস্থান দেখাবে না, শুধু "-" দেখাবে
          position: isMonthlyFailed ? "-" : banglaOrdinal(position),
          fine: `${finalFine}.00৳`,
          topStudent,
          teacherRemarks,
        });
      } else {
        // ---------------------------- ANNUAL mode ----------------------------
        // Uses the precomputed byStudent / classHighestBySubject /
        // annualPosition maps (published exams only, whole class).
        // Pre-compute the per-student report (published only, consistent with rows)
        const rep = await buildStudentAnnualReport(db, {
          studentId: st.id,
          year,
          subjectIds: null,
        });

        const subjMap = byStudent.get(st.id) ?? new Map<number, { name: string; isFourth: boolean; total: number; obtained: number }>();
        // stable subject order: Bangla name, same as the monthly engine
        const subjectEntries = Array.from(subjMap.entries()).sort((a, b) =>
          a[1].name.localeCompare(b[1].name, "bn")
        );

        const officialSubjects = subjectEntries.map(([sid, val]) => {
          const t = teacherMap.get(sid);
          const pct = val.total > 0 ? (val.obtained / val.total) * 100 : 0;
          const g = gradeFromPercentage(pct);

          return {
            subjectId: sid,
            subjectName: val.name,
            teacherName: t?.name,
            teacherShortName: t?.shortName,
            totalMarks: val.total,
            // FIX: real class highest (was: full marks, fabricated)
            classHighest: classHighestBySubject.get(sid) ?? val.obtained,
            obtained: val.obtained,
            grade: g.grade,
            gpa: g.gpa,
            isFourth: val.isFourth,
          };
        });

        const totalMarksSum = officialSubjects.reduce((acc, s) => acc + s.totalMarks, 0);
        const obtainedSum = officialSubjects.reduce((acc, s) => acc + s.obtained, 0);
        const annualPct = totalMarksSum > 0 ? (obtainedSum / totalMarksSum) * 100 : 0;
        const officialAnnual =
          officialSubjects.length > 0
            ? computeFinalGpa(
                officialSubjects.map((s) => ({ gpa: s.gpa, isFourth: s.isFourth })),
                annualPct
              )
            : { gpa: rep?.annual.overall.gpa ?? 0, grade: rep?.annual.overall.grade ?? "—" };
        const overallGpa = officialAnnual.gpa;
        const overallGrade = officialAnnual.grade;
        const isAnnualFailed = officialSubjects.some((s) => s.grade === "F" && !s.isFourth) || overallGrade === "F";

        cards.push({
          student: {
            id: st.id,
            name: st.name,
            roll: st.roll,
            className,
            division: st.division,
            section: st.section,
          },
          subjects: officialSubjects,
          overall: {
            totalMarks: totalMarksSum,
            classHighestTotal: 0,
            obtained: obtainedSum,
            grade: overallGrade,
            gpa: overallGpa,
            percentage: totalMarksSum > 0 ? Math.round((obtainedSum / totalMarksSum) * 100) : 0,
          },
          // যদি ফেল করে তবে রেজাল্ট কার্ডে কোনো অবস্থান দেখাবে না, শুধু "-" দেখাবে
          position: isAnnualFailed ? "-" : banglaOrdinal(annualPosition.get(st.id)),
          fine: "০০/-",
          topStudent: annualTopStudent,
          // No canned comments on official annual cards (see monthly note).
        });
      }
    }

    return ok({
      cards,
      studentsList: students.map((s) => ({ id: s.id, name: s.name, roll: s.roll })),
      availableDirectors,
      logoUrl,
      publicationLogoUrl,
      publicationName,
      cardBgUrl,
      academyName,
      mode,
      month,
      year,
      className,
      division,
      totalStudents: students.length,
    });
  } catch (e) {
    return handleError(e);
  }
}

export const dynamic = "force-dynamic";
