package c4

import (
	"context"
	_ "embed"
	"encoding/json"
	"io"
	"os/exec"
	"time"
)

//go:embed compiler.mjs
var script string

// The language service is CPU and memory intensive. Serialize compilations,
// including restarts, and don't start Node at all for ordinary Wiki pages.
var worker = compiler{slot: make(chan struct{}, 1), idle: time.Minute}

type compiler struct {
	slot  chan struct{}
	idle  time.Duration
	timer *time.Timer
	cmd   *exec.Cmd
	in    io.WriteCloser
	out   *json.Decoder
}

func (c *compiler) start() error {
	cmd := exec.Command("node", "--max-old-space-size=384", "--input-type=module", "--eval", script)
	cmd.Env = []string{"NODE_ENV=production"}
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return err
	}
	if err = cmd.Start(); err != nil {
		return err
	}
	c.cmd, c.in, c.out = cmd, in, json.NewDecoder(out)
	return nil
}

func (c *compiler) stop() {
	c.in.Close()
	c.cmd.Process.Kill()
	c.cmd.Wait()
	c.cmd, c.in, c.out = nil, nil, nil
}

func (c *compiler) compile(ctx context.Context, source string, dst *C4CanvasModel) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	select {
	case c.slot <- struct{}{}:
		defer func() { <-c.slot }()
	case <-ctx.Done():
		return ctx.Err()
	}
	if c.timer != nil {
		c.timer.Stop()
		c.timer = nil
	}
	if c.cmd == nil {
		if err := c.start(); err != nil {
			return err
		}
	}
	proc := c.cmd.Process
	interrupt := context.AfterFunc(ctx, func() { proc.Kill() })
	err := json.NewEncoder(c.in).Encode(source)
	if err == nil {
		err = c.out.Decode(dst)
	}
	if !interrupt() || err != nil {
		c.stop()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return err
	}
	// Recheck ownership after taking the slot: a busy compiler might have
	// replaced this timer while its callback was waiting.
	var timer *time.Timer
	timer = time.AfterFunc(c.idle, func() {
		c.slot <- struct{}{}
		defer func() { <-c.slot }()
		if c.timer == timer {
			c.stop()
			c.timer = nil
		}
	})
	c.timer = timer
	return nil
}
