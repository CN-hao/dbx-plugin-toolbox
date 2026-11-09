package main

import (
	"encoding/json"
	"log"
	"strings"

	"github.com/mountain/dbx-schema-diff/tools/schemadiff"
	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

type toolRoute struct {
	prefixes []string
	handler  dbxpluginsdk.Handler
}

type toolbox struct{ tools []toolRoute }

func (box *toolbox) Handle(context dbxpluginsdk.RequestContext, method string, params json.RawMessage, emitter *dbxpluginsdk.Emitter) (any, *dbxpluginsdk.PluginError) {
	for _, tool := range box.tools {
		for _, prefix := range tool.prefixes {
			if strings.HasPrefix(method, prefix) {
				return tool.handler.Handle(context, method, params, emitter)
			}
		}
	}
	return nil, dbxpluginsdk.MethodNotFound(method)
}

func main() {
	box := &toolbox{tools: []toolRoute{{prefixes: []string{"schema/", "source/", "workspace/"}, handler: &schemadiff.Handler{}}}}
	server := dbxpluginsdk.NewServer(dbxpluginsdk.Metadata{ID: "com.mountain.schema-diff", Version: "0.9.6", Capabilities: []string{}}, box)
	if err := server.Serve(); err != nil {
		log.Fatal(err)
	}
}
