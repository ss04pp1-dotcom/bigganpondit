import { describe, expect, test } from "bun:test";
import { calculateRanking } from "../src/lib/results/engine";

describe("merit ranking priority (GPA first, then total obtained marks)", () => {
  test("higher GPA (4.75, 113 marks) ranks 1st over lower GPA with higher marks (4.50, 117 marks)", () => {
    const ranked = calculateRanking([
      {
        studentId: 1,
        roll: 1,
        name: "Student A",
        gpa: 4.5,
        totalObtained: 117,
        percentage: (117 / 140) * 100,
      },
      {
        studentId: 2,
        roll: 2,
        name: "Student B",
        gpa: 4.75,
        totalObtained: 113,
        percentage: (113 / 140) * 100,
      },
    ]);

    expect(ranked[0].studentId).toBe(2);
    expect(ranked[0].position).toBe(1);
    expect(ranked[0].gpa).toBe(4.75);
    expect(ranked[0].totalObtained).toBe(113);

    expect(ranked[1].studentId).toBe(1);
    expect(ranked[1].position).toBe(2);
    expect(ranked[1].gpa).toBe(4.5);
    expect(ranked[1].totalObtained).toBe(117);
  });

  test("when GPA is tied, higher total obtained marks ranks 1st", () => {
    const ranked = calculateRanking([
      {
        studentId: 10,
        roll: 1,
        name: "Lower Marks",
        gpa: 4.75,
        totalObtained: 113,
        percentage: (113 / 140) * 100,
      },
      {
        studentId: 11,
        roll: 5,
        name: "Higher Marks",
        gpa: 4.75,
        totalObtained: 119,
        percentage: (119 / 140) * 100,
      },
    ]);

    expect(ranked[0].studentId).toBe(11);
    expect(ranked[0].position).toBe(1);
    expect(ranked[1].studentId).toBe(10);
    expect(ranked[1].position).toBe(2);
  });

  test("passing student with lower marks ranks ahead of failing student (GPA 0.00)", () => {
    const ranked = calculateRanking([
      {
        studentId: 20,
        roll: 1,
        name: "Failed One Subject",
        gpa: 0.0,
        totalObtained: 120,
        percentage: 85.7,
      },
      {
        studentId: 21,
        roll: 4,
        name: "Passed All",
        gpa: 3.25,
        totalObtained: 85,
        percentage: 60.7,
      },
    ]);

    expect(ranked[0].studentId).toBe(21);
    expect(ranked[0].position).toBe(1);
    expect(ranked[1].studentId).toBe(20);
    expect(ranked[1].position).toBe(2);
  });

  test("breaks identical GPA and totalObtained tie by percentage then roll ascending", () => {
    const ranked = calculateRanking([
      { studentId: 30, roll: 7, name: "Roll 7", gpa: 5.0, totalObtained: 130, percentage: 92.86 },
      { studentId: 31, roll: 3, name: "Roll 3", gpa: 5.0, totalObtained: 130, percentage: 92.86 },
    ]);

    expect(ranked[0].studentId).toBe(31);
    expect(ranked[0].position).toBe(1);
    expect(ranked[1].studentId).toBe(30);
    expect(ranked[1].position).toBe(2);
  });
});
