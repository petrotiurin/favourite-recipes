import { describe, expect, it } from "vitest";
import { answersText, changedGroups, correctionsFor, groupsAfter, photosLabel, rereadCount, type PhotoGroupAnswers, type PhotoGroupsCard } from "../photo-groups.ts";

const card: PhotoGroupsCard = {
  groups: [
    { photos: [1, 2], title: "Plum Tart", staged: true },
    { photos: [3], title: "No title", staged: false },
    { photos: [4, 5], title: "Dal", staged: false },
  ],
  questions: [
    { a: 2, b: 3, kind: "unsure", why: "" },
    { a: 4, b: 5, kind: "check", why: "" },
  ],
};
const none: PhotoGroupAnswers = { pairs: {}, moves: {} };
const ans = (pairs: PhotoGroupAnswers["pairs"] = {}, moves: PhotoGroupAnswers["moves"] = {}): PhotoGroupAnswers => ({ pairs, moves });

describe("the photo groups card's logic", () => {
  it("no answers: the groups stay, nothing is read again, and the message says so", () => {
    expect(groupsAfter(card, none)).toEqual({ groups: [{ id: 0, photos: [1, 2] }, { id: 1, photos: [3] }, { id: 2, photos: [4, 5] }], skipped: [] });
    expect(rereadCount(card, none)).toBe(0);
    expect(correctionsFor(card, none)).toEqual({ join: [], split: [], skip: [], remember: [] });
    expect(answersText(card, none)).toBe("The photos are grouped right.");
  });

  it("'same' on an unsure pair joins the two recipes, keeping the first one's id", () => {
    const a = ans({ "2-3": "same", "4-5": "same" });
    expect(groupsAfter(card, a).groups).toEqual([{ id: 0, photos: [1, 2, 3] }, { id: 2, photos: [4, 5] }]);
    expect([...changedGroups(card, a)]).toEqual([0]);
    expect(rereadCount(card, a)).toBe(3);
    expect(correctionsFor(card, a)).toEqual({ join: [[1, 2, 3]], split: [], skip: [], remember: [] });
    expect(answersText(card, a)).toBe("Photos 2 and 3: same recipe. Photos 4 and 5: same recipe.");
  });

  it("'two' on a check pair splits it; on photos already apart it is only remembered", () => {
    const a = ans({ "2-3": "two", "4-5": "two" });
    expect(groupsAfter(card, a).groups).toEqual([{ id: 0, photos: [1, 2] }, { id: 1, photos: [3] }, { id: 2, photos: [4] }, { id: 3, photos: [5] }]);
    expect(rereadCount(card, a)).toBe(2);
    expect(correctionsFor(card, a)).toEqual({ join: [], split: [[4, 5]], skip: [], remember: [[2, 3]] });
    expect(answersText(card, a)).toBe("Photos 2 and 3: two recipes. Photos 4 and 5: two recipes.");
  });

  it("moves: with another recipe, on its own and left out", () => {
    const a = ans({}, { "2": 3, "4": "new", "5": "skip" });
    const after = groupsAfter(card, a);
    expect(after.groups).toEqual([{ id: 0, photos: [1] }, { id: 1, photos: [2, 3] }, { id: 3, photos: [4] }]); // moved out before 5 was left out: a new recipe
    expect(after.skipped).toEqual([5]);
    expect(correctionsFor(card, a)).toEqual({ join: [[2, 3]], split: [[1, 2]], skip: [5], remember: [] });
    expect(answersText(card, a)).toBe("Photo 2 goes with photo 3. Photo 4 is a recipe of its own. Leave out photo 5.");
  });

  it("'a recipe of its own' for a photo already alone changes nothing", () => {
    const a = ans({}, { "3": "new" });
    expect(groupsAfter(card, a).groups.map((g) => g.photos)).toEqual([[1, 2], [3], [4, 5]]);
    expect(rereadCount(card, a)).toBe(0);
  });

  it("'two' then moved together after all: the join wins, nothing remembered", () => {
    const a = ans({ "2-3": "two" }, { "3": 2 });
    expect(correctionsFor(card, a)).toEqual({ join: [[1, 2, 3]], split: [], skip: [], remember: [] });
  });

  it("photosLabel", () => {
    expect(photosLabel([4])).toBe("Photo 4");
    expect(photosLabel([3, 5])).toBe("Photos 3 and 5");
    expect(photosLabel([1, 2, 3])).toBe("Photos 1, 2 and 3");
  });
});
