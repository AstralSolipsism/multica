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
  it("fully attributes an animated full notch and releases", () => {
    const { follow, tick } = makeFollow();
    tick(1000);
    follow.input(100);
    tick(16);
    expect(follow.onScroll(40)).toBe(false);
    follow.endInputFrame();
    tick(16);
    expect(follow.onScroll(80)).toBe(false);
    expect(follow.isFollowing()).toBe(false);
    tick(16);
    expect(follow.onScroll(100)).toBe(false);
  });

  it("counts the surface's fractional touch displacement", () => {
    const { follow } = makeFollow();
    follow.touchStart();
    follow.input(20);
    expect(follow.onScroll(20.5)).toBe(false);
    expect(follow.isFollowing()).toBe(true);
    follow.touchEnd();
    expect(follow.onScroll(45.25)).toBe(false);
    expect(follow.isFollowing()).toBe(false);
  });

  it("accumulates wheel notches spaced past the intent window", () => {
    const { follow, tick } = makeFollow();
    follow.input(30);
    expect(follow.onScroll(30)).toBe(false);
    expect(follow.isFollowing()).toBe(true);
    tick(500);
    follow.input(30);
    expect(follow.onScroll(60)).toBe(false);
    expect(follow.isFollowing()).toBe(false);
  });

  it("releases on the first full wheel notch, and settling content cannot pull back", () => {
    const { follow } = makeFollow();
    follow.input(100);
    expect(follow.onScroll(100)).toBe(false);
    expect(follow.isFollowing()).toBe(false);
    expect(follow.onResize(400)).toBe(false);
    expect(follow.onResize(700)).toBe(false);
  });

  it("keeps following through a sub-line trackpad brush", () => {
    const { follow } = makeFollow();
    follow.input(12);
    expect(follow.onScroll(12)).toBe(false);
    expect(follow.isFollowing()).toBe(true);
    expect(follow.onResize(300)).toBe(true);
    expect(follow.isFollowing()).toBe(true);
  });

  it("accumulates displacement across pins during a fast stream", () => {
    const { follow, tick } = makeFollow();
    follow.input(30);
    expect(follow.onScroll(30)).toBe(false);
    tick(400);
    expect(follow.onResize(240)).toBe(true);
    follow.input(30);
    expect(follow.onScroll(30)).toBe(false);
    expect(follow.isFollowing()).toBe(false);
  });

  it("does not inherit unconsumed intent from an old gesture", () => {
    const { follow, tick } = makeFollow();
    follow.input(300);
    tick(1000);
    follow.input(30);
    expect(follow.onScroll(30)).toBe(false);
    expect(follow.isFollowing()).toBe(true);
  });

  it("counts a mixed-direction gesture's net movement", () => {
    const { follow } = makeFollow();
    follow.input(20);
    follow.input(-15);
    follow.input(20);
    expect(follow.onScroll(25)).toBe(false);
    expect(follow.isFollowing()).toBe(true);
  });

  it("does not release on input alone", () => {
    const { follow, tick } = makeFollow();
    follow.input(100);
    tick(1000);
    expect(follow.onScroll(300)).toBe(true);
    follow.input(100);
    expect(follow.isFollowing()).toBe(true);
  });

  it("releases a scrollbar drag only past the release threshold", () => {
    const { follow } = makeFollow();
    follow.pointerDown(true);
    expect(follow.onScroll(30)).toBe(false);
    expect(follow.isFollowing()).toBe(true);
    follow.onScroll(80);
    expect(follow.isFollowing()).toBe(false);
    follow.pointerUp();
  });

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
