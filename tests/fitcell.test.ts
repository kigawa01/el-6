import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fitCell } from "../lib/fitCell";

const isDeviceInteger = (cell: number, dpr: number) =>
  Math.abs(cell * dpr - Math.round(cell * dpr)) < 0.01;

describe("fitCell", () => {
  it("dpr=1 では使える幅いっぱいの整数マス", () => {
    assert.deepEqual(fitCell(560, 8, 70, 1), { cell: 70, board: 560 });
    assert.deepEqual(fitCell(540, 8, 70, 1), { cell: 67, board: 536 });
  });

  it("dpr=1.5 / 2 / 3 でも端末ピクセルが整数", () => {
    for (const dpr of [1.5, 2, 3]) {
      const { cell, board } = fitCell(560, 8, 70, dpr);
      assert.equal(board, cell * 8);
      assert.ok(isDeviceInteger(cell, dpr), `dpr=${dpr} cell=${cell}`);
    }
  });

  it("dpr=1.25 では端末ピクセル整数になるよう 1 マス下げる", () => {
    const { cell, board } = fitCell(560, 8, 70, 1.25);
    assert.equal(cell, 68);
    assert.equal(board, 544);
    assert.equal(cell * 1.25, 85);
  });

  it("アリーナの 24 列でも端末ピクセル整数かつ幅に収まる", () => {
    const { cell, board } = fitCell(841, 24, 40, 1.25);
    assert.equal(board, cell * 24);
    assert.ok(board <= 841);
    assert.ok(isDeviceInteger(cell, 1.25));
  });

  it("極端に狭いときも 1 マス以上を返す", () => {
    assert.equal(fitCell(10, 24, 40, 1).cell, 1);
  });
});
