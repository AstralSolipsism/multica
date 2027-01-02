#!/usr/bin/env python3
"""Offline pipeline contract integration, never production candidate evidence.

Build tiny Go programs for six platforms, use the real backend archive builder,
Web assembler, Desktop asar/blockmap/stager and aggregate them. Images/installers
are explicitly synthetic; no Docker, network, project tags or Release writes.
"""
import copy
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
from unittest.mock import patch
import zipfile
import candidate as c

SOURCE = c.ROOT
CTX = {"run_id": "123", "run_attempt": "1"}
NEEDS = {key: {"result": "success"} for key in c.NEEDS}


def reject(fn, message):
    try:
        fn()
    except (ValueError, FileNotFoundError, subprocess.CalledProcessError, tarfile.FilterError) as error:
        assert message in str(error), (message, str(error))
    else:
        raise AssertionError("expected failure: " + message)


def fixture(root):
    for name in (".goreleaser.yml", "scripts/candidate.py", "scripts/build-backend.py", "scripts/check-release.mjs", "scripts/build-candidate-web.mjs",
                 "scripts/verify-candidate-feeds.mjs", "scripts/candidate-fixture.mjs", "apps/desktop/scripts/package.mjs", "apps/desktop/scripts/stage-candidate.mjs",
                 "packages/core/deployment/origin.json"):
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(SOURCE / name, target)
    for name, value in {".gitignore": "dist/\nnode_modules\n.next/\n__pycache__/\n", "apps/web/package.json": '{"version":"1.2.3"}',
                        "apps/desktop/package.json": '{"name":"fixture"}', "server/go.mod": "module example.invalid/candidatefixture\n\ngo 1.26.6\n",
                        "LICENSE": "fixture license", "NOTICE": "fixture notice", "README.md": "fixture readme", "README.zh.md": "translated fixture readme",
                        "server/ee/LICENSE": "fixture ee license", "packages/ee/LICENSE": "fixture ee license",
                        "server/migrations/001_init.up.sql": "SELECT 1;"}.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value)
    for name in c.backend.COMMANDS:
        target = root / "server/cmd" / name / "main.go"
        target.parent.mkdir(parents=True)
        body = '''package main
import ("encoding/json"; "fmt"; "os"; "runtime"; "strings")
var version,commit,date string
func main() {
    if os.Args[len(os.Args)-1] == "--help" {
        path, _, _ := strings.Cut(strings.Join(os.Args[1:], " "), " --")
        fmt.Println("multica", path, "[flags]")
        return
    }
    json.NewEncoder(os.Stdout).Encode(map[string]string{"version":version,"commit":commit,"date":date,"go":runtime.Version(),"os":runtime.GOOS,"arch":runtime.GOARCH}) }
''' if name == "multica" else f'''package main
import "fmt"
var version,commit,date string
func main() {{ fmt.Printf("{name} %s (commit: %s)\\n",version,commit) }}
'''
        target.write_text(body)
    git = lambda *args: c.run(["git", *args])
    git("init", "-b", "main")
    git("config", "user.email", "candidate@example.invalid")
    git("config", "user.name", "Candidate fixture")
    git("config", "commit.gpgsign", "false")
    git("config", "tag.gpgsign", "false")
    git("remote", "add", "origin", "https://github.com/" + c.REPOSITORY)
    git("add", ".")
    git("commit", "-m", "isolated candidate fixture")
    commit = git("rev-parse", "HEAD")
    git("update-ref", "refs/remotes/origin/main", commit)
    git("tag", "v1.2.3-labrastro.1")
    (root / "apps/desktop/node_modules").symlink_to(SOURCE / "apps/desktop/node_modules", target_is_directory=True)
    return {"LABRASTRO_RELEASE_REPOSITORY": c.REPOSITORY, "LABRASTRO_RELEASE_TAG": "v1.2.3-labrastro.1", "LABRASTRO_RELEASE_SHA": commit,
            "LABRASTRO_RELEASE_MODE": "candidate", "GITHUB_REPOSITORY": c.REPOSITORY, "GITHUB_RUN_ID": "123", "GITHUB_RUN_ATTEMPT": "1"}


def build_inputs(root, meta):
    for job in c.JOBS:
        c.begin(job, meta, CTX)
    archives = root / "dist/goreleaser"
    binaries = root / "dist/binaries"
    binaries.mkdir(parents=True)
    subprocess.run(["goreleaser", "release", "--clean", "--skip=publish"], cwd=root,
                   env={**os.environ, "GORELEASER_CURRENT_TAG": meta["tag"]}, check=True)
    for system, arch in {(s, a) for s, a, _ in c.cli_names(meta["version"])}:
        binary = binaries / (system + "-" + arch)
        name = next(n for s, a, n in c.cli_names(meta["version"]) if (s, a) == (system, arch))
        if system == "windows":
            with zipfile.ZipFile(archives / name) as z:
                binary.write_bytes(z.read("multica.exe"))
        else:
            with tarfile.open(archives / name) as t:
                binary.write_bytes(t.extractfile("multica").read())
        binary.chmod(0o755)
    subprocess.run(["python3", "scripts/build-backend.py"], cwd=root, check=True)
    subprocess.run(["node", "scripts/candidate-fixture.mjs"], cwd=root, check=True)
    assets = root / meta["artifact_dir"] / "assets"
    for job in c.JOBS:
        if job.startswith("desktop-"):
            shutil.copyfile(root / "dist" / ("host-" + job.removeprefix("desktop-") + ".json"), assets / "desktop-verification.json")
        if job.startswith("images-"):
            arch = job.removeprefix("images-")
            directory = root / meta["artifact_dir"] / "local-images" / ("linux-" + arch)
            directory.mkdir(parents=True)
            images = []
            for component in ("backend", "web"):
                item = {"component": component, "arch": arch, "os": "linux", "id": "sha256:" + "a" * 64,
                        "status": "verified", "build_method": "local_from_source", "registry_required": False,
                        "evidence": meta if component == "web" else {"cli": meta}}
                # Mirror the release graph: every architecture's backend image
                # and amd64's web image are archive-packaged; only arm64's web
                # image builds from source (the web archive is amd64-only).
                archive_packaged = component == "backend" or arch == "amd64"
                if archive_packaged:
                    evidence_name = "backend-build.json" if component == "backend" else "web-inventory.json"
                    archive_name = next(e["name"] for e in c.read(assets / evidence_name)["artifacts"]
                                        if e["component"] == component and e.get("arch", "amd64") == arch)
                    item["build_method"] = "local_from_archives"
                    item["archive"] = {"name": archive_name, "sha256": c.sha(assets / archive_name)}
                images.append(item)
            c.write_json(directory / "images.json", {**meta, "images": images, "fixture_only": True})
        c.seal(job, meta, CTX)
    inputs = root / "dist/inputs"
    inputs.mkdir()
    for job in c.JOBS:
        shutil.move(root / "dist/transfer" / job, inputs / ("candidate-123-1-" + job))
    shutil.rmtree(root / meta["artifact_dir"])
    shutil.rmtree(root / "apps/desktop/dist")
    return inputs


def main():
    # Inspect the actual YAML graph, not a second hand-written workflow.
    workflow = json.loads(subprocess.check_output(["node", "-e", "console.log(JSON.stringify(require('./apps/desktop/node_modules/js-yaml').load(require('fs').readFileSync('.github/workflows/release.yml','utf8'))))"], cwd=SOURCE, text=True))
    jobs = workflow["jobs"]
    assert set(jobs["assemble"]["needs"]) == set(c.NEEDS)
    assert "always()" in jobs["assemble"]["if"] and jobs["draft"]["needs"] == "assemble"
    assert jobs["draft"]["permissions"] == {"contents": "write"}
    assert not any("permissions" in v for k, v in jobs.items() if k != "draft")
    assert {r["platform"] for r in jobs["desktop"]["strategy"]["matrix"]["include"]} == {"win", "linux"}
    gate = jobs["assemble"]["steps"][0]["run"]
    for job in c.NEEDS:
        for state in ("skipped", "failure", "cancelled", None):
            needs = copy.deepcopy(NEEDS)
            needs[job]["result"] = state
            reject(lambda: c.check_needs(needs), "required jobs")
            value = subprocess.run(["bash", "-e", "-c", gate], env={**os.environ, "CANDIDATE_NEEDS": json.dumps(needs)}, capture_output=True)
            assert value.returncode != 0, (job, state)
    with tempfile.TemporaryDirectory(prefix="candidate-contract-") as temp, patch.object(c, "ROOT", Path(temp)):
        root = Path(temp)
        env = fixture(root)
        with patch.dict(os.environ, env):
            # The fixture bakes the production CDN origin; CI exports an empty
            # NEXT_ASSET_PREFIX on pull_request events, which is a rejected input.
            os.environ.pop("NEXT_ASSET_PREFIX", None)
            meta = c.identity()
            inputs = build_inputs(root, meta)
            c.load_inputs(inputs, meta, CTX)
            # A zero exit with help for a different command is not support.
            reject(lambda: c.verify_cli_options([root / "dist/binaries/linux-amd64", "version"], root),
                   "CLI did not resolve")
            receipt_path = inputs / "candidate-123-1-cli/receipt.json"
            original = c.read(receipt_path)
            for field, value in (("run_id", "999"), ("run_attempt", "2"), ("version", "1.2.3-labrastro.2"), ("repository", "other/repo"), ("result", "skipped")):
                c.write_json(receipt_path, {**original, field: value})
                reject(lambda: c.load_inputs(inputs, meta, CTX), "identity differs" if field in ("version", "repository") else "receipt")
            c.write_json(receipt_path, original)
            residue = receipt_path.parent / "unexpected/receipt.json"
            residue.parent.mkdir()
            residue.write_text("{}")
            reject(lambda: c.load_inputs(inputs, meta, CTX), "payload")
            shutil.rmtree(residue.parent)
            package = next((inputs / "candidate-123-1-cli").glob("*.zip"))
            saved = package.read_bytes()
            package.write_bytes(saved + b"corrupt")
            reject(lambda: c.load_inputs(inputs, meta, CTX), "payload")
            package.unlink()
            reject(lambda: c.load_inputs(inputs, meta, CTX), "payload")
            package.write_bytes(saved)
            with patch.dict(os.environ, {"GITHUB_REPOSITORY": "other/repo"}):
                reject(c.context, "target GitHub repository")
            output = root / meta["artifact_dir"]
            with patch.object(c, "verify_candidate", side_effect=ValueError("late validation failure")):
                reject(lambda: c.assemble(inputs, output, meta, CTX, NEEDS), "late validation failure")
            assert not (output / "assets/manifest.json").exists()
            assert not (output / "assets/release-validation.json").exists()
            assert not (output / "downloads/releases" / meta["tag"] / "release-validation.json").exists()
            shutil.rmtree(output)
            shutil.rmtree(root / "apps/desktop/dist")
            c.assemble(inputs, output, meta, CTX, NEEDS)
            manifest = c.verify_candidate(output, meta, CTX)
            cli = c.read(output / "assets/release-validation.json")["cli"]
            assert sorted(row["version_execution"] for row in cli if row["os"] == "linux") == ["native", "qemu"]
            assert manifest["internal_upload_complete"] is False and len(manifest["images"]) == 4
            reject(lambda: c.assemble(inputs, output, meta, CTX, NEEDS), "already exists")
            reject(lambda: c.verify_cli(output / "assets", {**meta, "commit": "b" * 40}), "wrong vcs.revision")
            # An archive-anchored image whose anchor drifts from the candidate's
            # own archive bytes must fail assembly; so must an anchor claimed by
            # a source-built image. Rebuild from a tampered bundle.
            bundle = inputs / "candidate-123-1-images-amd64" / "images.json"
            original_bundle = bundle.read_bytes()
            for mutate in (lambda item: item.update(archive={"name": item["archive"]["name"], "sha256": "f" * 64}),
                           lambda item: item.update(build_method="local_from_source"),
                           lambda item: item.update(archive={}),
                           lambda item: item.update(archive=[]),
                           lambda item: item.update(archive={**item["archive"], "name": f'labrastro-web-{meta["version"]}-linux-amd64-node-standalone.tar.gz'})):
                payload = json.loads(original_bundle)
                anchor = next(item for item in payload["images"] if item.get("archive"))
                mutate(anchor)
                bundle.write_text(json.dumps(payload))
                receipt = c.read(bundle.parent / "receipt.json")
                receipt["files"] = [{"name": f["name"], "bytes": bundle.stat().st_size, "sha256": c.sha(bundle)}
                                    if f["name"] == "images.json" else f for f in receipt["files"]]
                c.write_json(bundle.parent / "receipt.json", receipt)
                shutil.rmtree(output)
                shutil.rmtree(root / "apps/desktop/dist")
                reject(lambda: c.assemble(inputs, output, meta, CTX, NEEDS), "archive")
                bundle.write_bytes(original_bundle)
                c.write_json(bundle.parent / "receipt.json",
                             {**receipt, "files": [{"name": f["name"], "bytes": bundle.stat().st_size, "sha256": c.sha(bundle)}
                                                   if f["name"] == "images.json" else f for f in receipt["files"]]})
            # The compiled assetPrefix inside the web archive must be the
            # candidate CDN origin and agree with web-build.json (OL-1864).
            web_bundle = inputs / "candidate-123-1-web"
            originals = {p.name: p.read_bytes() for p in web_bundle.iterdir() if p.name != "receipt.json"}
            receipt = c.read(web_bundle / "receipt.json")
            tree = f'labrastro-web-{meta["version"]}-linux-amd64-node-standalone'
            archive_name = tree + ".tar.gz"
            # The builder recorded the resolved candidate CDN origin.
            assert c.read(web_bundle / "web-build.json")["asset_prefix"] == c.asset_prefix()

            def tamper(archive_prefix=None, evidence_prefix=None):
                archive = web_bundle / archive_name
                with tempfile.TemporaryDirectory() as work:
                    c.extract(archive, Path(work), tree)
                    unpacked = Path(work) / tree
                    if archive_prefix is not None:
                        (unpacked / "apps/web/.next/required-server-files.json").write_text(json.dumps({"config": {"assetPrefix": archive_prefix}}))
                    if evidence_prefix is not None:
                        # A builder that recorded the wrong prefix, in both its
                        # embedded and flat evidence copies.
                        evidence = c.read(unpacked / "web-build.json")
                        evidence["asset_prefix"] = evidence_prefix
                        c.write_json(unpacked / "web-build.json", evidence)
                        c.write_json(web_bundle / "web-build.json", evidence)
                    with tarfile.open(archive, "w:gz") as tar:
                        for path in sorted(unpacked.rglob("*")):
                            tar.add(path, arcname=f'{tree}/{path.relative_to(unpacked).as_posix()}', recursive=False)
                # The inventory pins both files' bytes; keep it self-consistent
                # so assembly reaches the asset-prefix check itself.
                inventory = c.read(web_bundle / "web-inventory.json")
                for entry in inventory["artifacts"]:
                    if entry["name"] in {archive_name, "web-build.json"}:
                        entry.update(bytes=(web_bundle / entry["name"]).stat().st_size, sha256=c.sha(web_bundle / entry["name"]))
                c.write_json(web_bundle / "web-inventory.json", inventory)
                c.write_json(web_bundle / "receipt.json", {**receipt, "files": [
                    {"name": f["name"], "bytes": (web_bundle / f["name"]).stat().st_size, "sha256": c.sha(web_bundle / f["name"])}
                    if f["name"] in {"web-inventory.json", "web-build.json", archive_name} else f for f in receipt["files"]]})
                shutil.rmtree(output, ignore_errors=True)
                shutil.rmtree(root / "apps/desktop/dist", ignore_errors=True)
                reject(lambda: c.assemble(inputs, output, meta, CTX, NEEDS), "asset prefix differs" if evidence_prefix else "assetPrefix differs")
                for name, body in originals.items():
                    (web_bundle / name).write_bytes(body)
                c.write_json(web_bundle / "receipt.json", receipt)

            tamper(archive_prefix="")
            tamper(evidence_prefix="https://static.example.com")
            shutil.rmtree(output)
            shutil.rmtree(root / "apps/desktop/dist", ignore_errors=True)
            c.assemble(inputs, output, meta, CTX, NEEDS)
            c.verify_candidate(output, meta, CTX)
            missing = output / "downloads/desktop" / meta["tag"] / f'labrastro-desktop-{meta["version"]}-windows-arm64.exe'
            saved = missing.read_bytes()
            missing.unlink()
            reject(lambda: c.verify_candidate(output, meta, CTX), "download set")
            missing.write_bytes(saved)
            feed = output / "activation/desktop/latest.yml"
            saved_feed = feed.read_bytes()
            feed.write_text("version: incorrect\n")
            reject(lambda: c.verify_candidate(output, meta, CTX), "verify-candidate-feeds")
            feed.write_bytes(saved_feed)
            # Existing draft and API failure must prevent every write. No gh
            # process is called by this test; the full writer is exercised.
            with patch.object(c, "gh", return_value=json.dumps([[{"tag_name": meta["tag"]}]])) as gh:
                reject(lambda: c.publish(output, meta, CTX), "Release already exists")
                assert gh.call_count == 1 and gh.call_args.args[0][0] == "api"
            with patch.object(c, "gh", side_effect=subprocess.CalledProcessError(1, "offline")) as gh:
                reject(lambda: c.publish(output, meta, CTX), "offline")
                assert gh.call_count == 1
            for corrupt in (False, True):
                calls = []

                def fake_gh(args):
                    calls.append(args)
                    if args[0] == "api":
                        assert args[1].startswith("repos/" + c.REPOSITORY + "/")
                        return json.dumps([] if "/releases?" in args[1] else {"ref": "refs/tags/" + meta["tag"], "object": {"sha": meta["tag_object"]}})
                    assert args[args.index("--repo") + 1] == c.REPOSITORY
                    if args[1] == "create":
                        assert "--verify-tag" in args and "--draft" in args and "--latest=false" in args
                    if args[1] == "view":
                        return json.dumps({"isDraft": True, "tagName": meta["tag"], "assets": [{"name": p.name} for p in c.files_in(output / "assets")]})
                    if args[1] == "download":
                        destination = Path(args[args.index("--dir") + 1])
                        for p in c.files_in(output / "assets"):
                            shutil.copyfile(p, destination / p.name)
                        if corrupt:
                            (destination / "NOTICE-extra").write_text("unexpected remote residue")
                    return ""

                with patch.object(c, "gh", side_effect=fake_gh):
                    if corrupt:
                        reject(lambda: c.publish(output, meta, CTX), "asset set differs")
                        assert not any(call[:2] == ["release", "edit"] for call in calls)
                        assert "INCOMPLETE" in (output.parent / "candidate-notes.md").read_text()
                    else:
                        c.publish(output, meta, CTX)
                        assert calls[-1][:2] == ["release", "edit"] and "--draft=true" in calls[-1]
                assert not any("--clobber" in call or "delete" in call for call in calls)
            with patch.object(c, "gh", return_value=json.dumps({"ref": "refs/tags/" + meta["tag"], "object": {"sha": "f" * 40}})):
                reject(lambda: c.remote_tag(meta), "remote tag object changed")
            # Tar traversal and linked payloads fail before being consumed.
            archive = root / "dist/unsafe.tar"
            with tarfile.open(archive, "w") as tar:
                entry = tarfile.TarInfo("../escape")
                entry.size = 1
                tar.addfile(entry, io.BytesIO(b"x"))
            reject(lambda: c.extract(archive, root / "dist/extract"), "unsafe path")
            (inputs / "candidate-123-1-cli/linked").symlink_to(receipt_path)
            reject(lambda: c.load_inputs(inputs, meta, CTX), "linked handoff")
    print("PASS: complete offline contract assembly; 32 job-failure gates; missing/corrupt/version/repository/attempt/feed/existing-release/API/traversal/asset-prefix failures. Synthetic fixtures only.")


if __name__ == "__main__":
    main()
