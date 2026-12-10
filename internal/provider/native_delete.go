package provider

import (
	"context"
	"errors"
	"time"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider/rpc"
)

type NativeDeleteCapability struct {
	Supported    bool   `json:"supported"`
	Instructions string `json:"instructions"`
}
type NativeDeletionProvider interface {
	NativeDeleteCapability(context.Context) (NativeDeleteCapability, error)
	DeleteNativeSession(context.Context, string, string) error
	FindNativeSessionForDelete(context.Context, string) (Session, bool, error)
}

func (p *CodexAdapter) deletionSource() (NativeDeletionProvider, error) {
	source, ok := p.History.(NativeDeletionProvider)
	if !ok {
		return nil, errors.New("Codex 原生删除不可用")
	}
	return source, nil
}
func (p *CodexAdapter) NativeDeleteCapability(ctx context.Context) (NativeDeleteCapability, error) {
	source, err := p.deletionSource()
	if err != nil {
		return NativeDeleteCapability{}, err
	}
	return source.NativeDeleteCapability(ctx)
}
func (p *CodexAdapter) DeleteNativeSession(ctx context.Context, id, dir string) error {
	source, err := p.deletionSource()
	if err != nil {
		return err
	}
	err = source.DeleteNativeSession(ctx, id, dir)
	p.invalidateHistory()
	return err
}
func (p *CodexAdapter) FindNativeSessionForDelete(ctx context.Context, id string) (Session, bool, error) {
	source, err := p.deletionSource()
	if err != nil {
		return Session{}, false, err
	}
	return source.FindNativeSessionForDelete(ctx, id)
}
func (*CodexRPC) NativeDeleteCapability(context.Context) (NativeDeleteCapability, error) {
	return NativeDeleteCapability{Supported: true}, nil
}
func (c *CodexRPC) DeleteNativeSession(parent context.Context, id, dir string) error {
	if !uuidPattern.MatchString(id) {
		return errors.New("Codex 删除需要完整会话 UUID")
	}
	return c.withSession(parent, 15*time.Second, "TheOne", true, func(_ context.Context, r *rpc.Session) error {
		var result map[string]any
		return r.Call("thread/delete", map[string]string{"threadId": id}, &result)
	})
}
func (c *CodexRPC) FindNativeSessionForDelete(ctx context.Context, id string) (Session, bool, error) {
	for _, archived := range []bool{false, true} {
		list, err := c.listSessionHistory(ctx, archived, true)
		if err != nil {
			return Session{}, false, err
		}
		for _, v := range list {
			if v.Ref.ID == id {
				return v, true, nil
			}
		}
	}
	return Session{}, false, nil
}
