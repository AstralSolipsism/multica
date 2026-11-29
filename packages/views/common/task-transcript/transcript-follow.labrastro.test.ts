// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createLiveEndFollow, FOLLOW_RELEASE_THRESHOLD } from "./transcript-follow";

function makeFollow(startAt = 0) {
  let time = startAt;
  const follow = createLiveEndFollow(() => time);
  follow.setActive(true);
  return { follow, tick: (ms: number) => { time += ms; } };
}

describe("Labrastro live-end follow release threshold", () => {
  it("never releases exactly at the threshold", () => {
    const { follow } = makeFollow();
    follow.pointerDown(true);
    follow.onScroll(FOLLOW_RELEASE_THRESHOLD);
    expect(follow.isFollowing()).toBe(true);
    follow.onScroll(FOLLOW_RELEASE_THRESHOLD + 1);
    expect(follow.isFollowing()).toBe(false);
    follow.pointerUp();
  });

  it("forgives exactly one line of wheel scrolling, releases one pixel past it", () => {
    const { follow, tick } = makeFollow();
    follow.input(FOLLOW_RELEASE_THRESHOLD);
    expect(follow.onScroll(FOLLOW_RELEASE_THRESHOLD)).toBe(false);
    expect(follow.isFollowing()).toBe(true);
    tick(400);
    follow.input(1);
    expect(follow.onScroll(FOLLOW_RELEASE_THRESHOLD + 1)).toBe(false);
    expect(follow.isFollowing()).toBe(false);
  });

  it("re-engages when a short scrollbar drag returns to the live end", () => {
    const { follow } = makeFollow();
    follow.pointerDown(true);
    follow.onScroll(100);
    expect(follow.isFollowing()).toBe(false);
    follow.onScroll(50);
    expect(follow.isFollowing()).toBe(false);
    follow.onScroll(0);
    expect(follow.isFollowing()).toBe(true);
    follow.pointerUp();
    expect(follow.onResize(180)).toBe(true);
  });

  it("does not re-release when a long scrollbar drag re-enters the edge zone", () => {
    const { follow } = makeFollow();
    follow.pointerDown(true);
    follow.onScroll(500);
    expect(follow.isFollowing()).toBe(false);
    follow.onAtEdgeChange(true);
    expect(follow.onScroll(110)).toBe(false);
    expect(follow.isFollowing()).toBe(true);
    follow.onScroll(30);
    expect(follow.isFollowing()).toBe(true);
    follow.onScroll(0);
    expect(follow.isFollowing()).toBe(true);
    follow.pointerUp();
    expect(follow.onResize(180)).toBe(true);
  });

  it("forgets earlier displacement after re-entering the edge zone", () => {
    const { follow } = makeFollow();
    follow.input(200);
    follow.onScroll(200);
    expect(follow.isFollowing()).toBe(false);
    follow.onAtEdgeChange(true);
    expect(follow.onScroll(110)).toBe(true);
    follow.onScroll(0);
    follow.input(12);
    expect(follow.onScroll(12)).toBe(false);
    expect(follow.isFollowing()).toBe(true);
  });

  it("reengage keeps held-pointer state", () => {
    const { follow } = makeFollow();
    follow.pointerDown(false);
    follow.reengage();
    expect(follow.isFollowing()).toBe(true);
    expect(follow.onScroll(600)).toBe(false);
    follow.pointerUp();
    expect(follow.onScroll(600)).toBe(true);
  });
});
