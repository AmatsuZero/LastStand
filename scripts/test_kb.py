"""Exercise incremental indexing through the actual CLI and Git hook."""
import hashlib
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest


SOURCE = Path(__file__).resolve().parent
REPO_ROOT = SOURCE.parent


class IncrementalIndexTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        (self.root / "scripts/git-hooks").mkdir(parents=True)
        shutil.copy2(SOURCE / "kb.py", self.root / "scripts/kb.py")
        shutil.copy2(SOURCE / "kb", self.root / "scripts/kb")
        shutil.copy2(SOURCE / "uv-run.sh", self.root / "scripts/uv-run.sh")
        for hook in ("post-commit", "post-merge"):
            shutil.copy2(SOURCE / "git-hooks" / hook, self.root / "scripts/git-hooks" / hook)
        for manifest in (".python-version", "pyproject.toml", "uv.lock"):
            shutil.copy2(REPO_ROOT / manifest, self.root / manifest)
        self.article = self.root / "content/posts/fixture/index.md"
        self.article.parent.mkdir(parents=True)
        self.env = dict(os.environ, KB_HOME=str(self.root))
        self.env["UV_PROJECT_ENVIRONMENT"] = str(self.root / ".venv")
        # Keep a caller's repository/index settings out of the isolated Git fixture.
        for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"):
            self.env.pop(name, None)
        self.env["GIT_CONFIG_GLOBAL"] = os.devnull
        self.env["GIT_CONFIG_NOSYSTEM"] = "1"
        self.write_article("First version")

    def write_article(self, title):
        self.article.write_text(
            '---\ntitle: "' + title + '"\ndraft: true\n'
            'categories: ["绿联工作笔记"]\ntags: ["踩坑"]\n---\n\n## 现象\nFixture body.\n',
            encoding="utf-8",
        )

    def run_cli(self, *args):
        return subprocess.run(
            [sys.executable, str(self.root / "scripts/kb.py"), *args],
            env=self.env, cwd=self.root, capture_output=True, text=True, timeout=10,
        )

    def assert_current_index(self, title):
        with sqlite3.connect(self.root / "kb.db") as database:
            self.assertEqual(database.execute("SELECT title FROM posts").fetchall(), [(title,)])
            self.assertEqual(database.execute("SELECT hash FROM meta").fetchone()[0],
                             hashlib.sha256(self.article.read_bytes()).hexdigest())

    def test_modified_draft_replaces_existing_index_row(self):
        self.assertEqual(self.run_cli("build").returncode, 0)
        self.write_article("Updated draft")
        result = self.run_cli("build")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_current_index("Updated draft")
        result = self.run_cli("search", "Updated draft")
        self.assertIn("Updated draft", result.stdout)

    def test_existing_article_leaving_scope_is_removed(self):
        (self.root / "kb.toml").write_text('[scope]\ninclude_categories = ["绿联工作笔记"]\n')
        self.assertEqual(self.run_cli("build").returncode, 0)
        self.article.write_text('---\ntitle: "Other"\ncategories: ["Other"]\n---\nBody.\n')
        result = self.run_cli("build")
        self.assertEqual(result.returncode, 0, result.stderr)
        with sqlite3.connect(self.root / "kb.db") as database:
            self.assertEqual(database.execute("SELECT COUNT(*) FROM posts").fetchone()[0], 0)

    def test_install_creates_a_uv_backed_path_command(self):
        home = self.root / "home"
        bin_dir = home / "bin"
        bin_dir.mkdir(parents=True)
        env = dict(self.env, HOME=str(home))
        result = subprocess.run(
            [sys.executable, str(self.root / "scripts/kb.py"), "install"],
            env=env, cwd=self.root, capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        command = bin_dir / "kb"
        self.assertTrue(command.is_symlink())
        self.assertEqual(command.resolve(), (self.root / "scripts/kb").resolve())
        elsewhere = home / "outside"
        elsewhere.mkdir()
        result = subprocess.run(
            [str(command), "stats"], env=env, cwd=elsewhere,
            capture_output=True, text=True, timeout=20,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("已索引笔记：1 篇", result.stdout)

    def test_commit_hook_refreshes_changed_article_without_push(self):
        def git(*args):
            result = subprocess.run(
                ["git", "-c", "core.hooksPath=.git/hooks", "-c", "user.name=Fixture",
                 "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", *args],
                env=self.env, cwd=self.root, capture_output=True, text=True, timeout=10,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            return result

        git("init")
        self.assertEqual(self.run_cli("init").returncode, 0)
        git("add", "content")
        git("commit", "-m", "Initial draft")
        self.assert_current_index("First version")
        self.write_article("Changed by commit")
        git("add", "content")
        result = git("commit", "-m", "Update draft")
        self.assertNotIn("Traceback", result.stderr)
        self.assert_current_index("Changed by commit")

    def test_init_and_commit_hook_work_from_git_worktree(self):
        def git(cwd, *args):
            env = dict(self.env)
            if cwd != self.root:
                env["KB_HOME"] = str(cwd)
                env["UV_PROJECT_ENVIRONMENT"] = str(cwd / ".venv")
            result = subprocess.run(
                ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "-c", "commit.gpgsign=false", *args],
                env=env, cwd=cwd, capture_output=True, text=True, timeout=10,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            return result

        git(self.root, "init")
        git(self.root, "add", "scripts", ".python-version", "pyproject.toml", "uv.lock", "content")
        git(self.root, "commit", "-m", "Initial fixture")
        checkout = self.root.parent / f"{self.root.name}-worktree"
        self.addCleanup(shutil.rmtree, checkout, ignore_errors=True)
        git(self.root, "worktree", "add", str(checkout), "--detach")
        result = subprocess.run(
            [sys.executable, str(checkout / "scripts/kb.py"), "init"],
            env=dict(self.env, KB_HOME=str(checkout), UV_PROJECT_ENVIRONMENT=str(checkout / ".venv")), cwd=checkout,
            capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        article = checkout / "content/posts/fixture/index.md"
        article.write_text(article.read_text(encoding="utf-8").replace("First version", "Worktree version"), encoding="utf-8")
        git(checkout, "add", "content")
        git(checkout, "commit", "-m", "Update from worktree")
        with sqlite3.connect(checkout / "kb.db") as database:
            self.assertEqual(database.execute("SELECT title FROM posts").fetchall(), [("Worktree version",)])


if __name__ == "__main__":
    unittest.main()
