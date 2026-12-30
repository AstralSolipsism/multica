//go:build unix

package main

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestListenAfterCrash(t *testing.T) {
	path := filepath.Join(t.TempDir(), "v")
	old, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	old.SetUnlinkOnClose(false)
	old.Close()

	live, err := listen(path)
	if err != nil {
		t.Fatal(err)
	}
	defer live.Close()
	info, err := os.Lstat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal(info, err)
	}
	if second, err := listen(path); err == nil {
		second.Close()
		t.Fatal("replaced a live verifier")
	}
	if after, err := os.Lstat(path); err != nil || !os.SameFile(info, after) {
		t.Fatal("lost the original socket")
	}
}

func TestListenPreservesFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "v")
	if err := os.WriteFile(path, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if listener, err := listen(path); err == nil {
		listener.Close()
		t.Fatal("unexpected listener")
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "keep" {
		t.Fatal("removed non-socket", err)
	}
}

func TestListenPreservesDatagramSocket(t *testing.T) {
	// A stream dial fails with a protocol error even though the socket is live.
	path := filepath.Join(t.TempDir(), "v")
	conn, err := net.ListenPacket("unixgram", path)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if listener, err := listen(path); err == nil {
		listener.Close()
		t.Fatal("replaced a live datagram socket")
	}
	if _, err := os.Lstat(path); err != nil {
		t.Fatal(err)
	}
}
