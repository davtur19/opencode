import { describe, expect, setSystemTime } from "bun:test"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { Effect, Layer } from "effect"
import { testEffect } from "../lib/effect"
import { stdio, world } from "./harness"

const it = testEffect(Layer.empty)

describe("MCP demand gating", () => {
  it.live("keeps configured servers down until demanded", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({
        demandAll: false,
        servers: { resources: stdio({ era: "modern" }) },
      })
      expect(yield* place.status("resources")).toEqual({ status: "disabled" })
      expect(yield* place.mcp.tools()).toEqual([])

      expect(yield* place.mcp.demand("resources")).toBe(true)
      expect((yield* place.status("resources"))?.status).toBe("connected")
      expect((yield* place.mcp.tools()).length).toBeGreaterThan(0)

      // A started server keeps its lifecycle; later demands never restart it.
      expect(yield* place.mcp.demand("resources")).toBe(false)
    }),
  )

  it.live("leaves explicitly disabled servers down when demanded", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({
        demandAll: false,
        servers: { resources: stdio({ era: "modern" }, { disabled: true }) },
      })
      expect(yield* place.mcp.demand("resources")).toBe(false)
      expect(yield* place.status("resources")).toEqual({ status: "disabled" })
    }),
  )

  it.live("retries a failed start after the cooldown, bounded by consecutive failures", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({
        demandAll: false,
        servers: { resources: new ConfigMCP.Local({ type: "local", command: ["example-mcp"] }) },
      })
      const status = () => place.status("resources")
      try {
        // The first demand runs the start; the failure leaves the server started-and-failed.
        expect(yield* place.mcp.demand("resources")).toBe(true)
        expect((yield* status())?.status).toBe("failed")
        expect(yield* place.mcp.demand("resources")).toBe(false)

        // Past the cooldown the next demand tries again...
        setSystemTime(Date.now() + 61_000)
        expect(yield* place.mcp.demand("resources")).toBe(true)
        expect(yield* place.mcp.demand("resources")).toBe(false)

        // ...until the consecutive-failure budget is spent for good.
        setSystemTime(Date.now() + 61_000)
        expect(yield* place.mcp.demand("resources")).toBe(true)
        expect(yield* place.mcp.demand("resources")).toBe(false)
        setSystemTime(Date.now() + 610_000)
        expect(yield* place.mcp.demand("resources")).toBe(false)
      } finally {
        // No argument resumes real time.
        setSystemTime()
      }
    }),
  )
})
