package codex

import (
	"context"
	"errors"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/provider/rpc"
)

func (p *Adapter) deletionSource() (provider.NativeDeletionProvider, error) {
	source, ok := p.History.(provider.NativeDeletionProvider)
	if !ok {
		return nil, errors.New("Codex 原生删除不可用")
	}
	return source, nil
}
func (p *Adapter) NativeDeleteCapability(ctx context.Context) (provider.NativeDeleteCapability, error) {
	source, err := p.deletionSource()
	if err != nil {
		return provider.NativeDeleteCapability{}, err
	}
	return source.NativeDeleteCapability(ctx)
}
func (p *Adapter) DeleteNativeSession(ctx context.Context, id, dir string) error {
	source, err := p.deletionSource()
	if err != nil {
		return err
	}
	err = source.DeleteNativeSession(ctx, id, dir)
	p.invalidateHistory()
	return err
}
func (p *Adapter) FindNativeSessionForDelete(ctx context.Context, id string) (provider.Session, bool, error) {
	source, err := p.deletionSource()
	if err != nil {
		return provider.Session{}, false, err
	}
	return source.FindNativeSessionForDelete(ctx, id)
}
func (*RPC) NativeDeleteCapability(context.Context) (provider.NativeDeleteCapability, error) {
	return provider.NativeDeleteCapability{Supported: true}, nil
}
func (c *RPC) DeleteNativeSession(parent context.Context, id, dir string) error {
	if !provider.ValidUUID(id) {
		return errors.New("Codex 删除需要完整会话 UUID")
	}
	return c.withSession(parent, 15*time.Second, "TheOne", true, func(_ context.Context, r *rpc.Session) error {
		var result map[string]any
		return r.Call("thread/delete", map[string]string{"threadId": id}, &result)
	})
}
func (c *RPC) FindNativeSessionForDelete(ctx context.Context, id string) (provider.Session, bool, error) {
	for _, archived := range []bool{false, true} {
		list, err := c.listSessionHistory(ctx, archived, true)
		if err != nil {
			return provider.Session{}, false, err
		}
		for _, v := range list {
			if v.Ref.ID == id {
				return v, true, nil
			}
		}
	}
	return provider.Session{}, false, nil
}
