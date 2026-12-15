// rtc-peer carries one SSH or attended MCP stream on a reliable DataChannel.
// Only the local parent uses stdio. The first line in each direction is SDP.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"time"

	"github.com/pion/datachannel"
	"github.com/pion/ice/v4"
	"github.com/pion/logging"
	"github.com/pion/webrtc/v4"
)

func main() {
	if (len(os.Args) != 3 && len(os.Args) != 4) || (os.Args[1] != "offer" && os.Args[1] != "answer") {
		os.Exit(2)
	}
	label := "tunnel-remote/ssh/1"
	if len(os.Args) == 4 {
		if os.Args[3] != "mcp" {
			os.Exit(2)
		}
		label = "tunnel-remote/mcp/1"
	}
	if run(os.Args[1] == "offer", os.Args[2], label) != nil {
		os.Exit(1)
	}
}

func run(caller bool, stun, label string) error {
	setup := 15 * time.Second
	if label == "tunnel-remote/mcp/1" {
		setup = 25 * time.Second
	}
	deadline := time.AfterFunc(setup, func() { os.Exit(1) })
	defer deadline.Stop()
	settings := webrtc.SettingEngine{}
	settings.DetachDataChannels()
	settings.EnableDataChannelBlockWrite(true)
	settings.SetICETimeouts(5*time.Second, 10*time.Second, 2*time.Second)
	settings.SetSTUNGatherTimeout(1800 * time.Millisecond)
	settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6})
	// Keep stdout binary-clean, including when Pion encounters network errors.
	logger := logging.NewDefaultLoggerFactory()
	logger.Writer = io.Discard
	settings.LoggerFactory = logger
	if os.Getenv("TR_RTC_LOOPBACK_ONLY") == "1" {
		settings.SetIncludeLoopbackCandidate(true)
		settings.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })
	}
	cfg := webrtc.Configuration{}
	if stun != "" && os.Getenv("TR_RTC_LOOPBACK_ONLY") != "1" {
		cfg.ICEServers = []webrtc.ICEServer{{URLs: []string{stun}}}
	}
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(cfg)
	if err != nil {
		return err
	}
	defer pc.Close()
	ready := make(chan datachannel.ReadWriteCloser, 1)
	failed := make(chan struct{}, 1)
	fail := func() {
		select {
		case failed <- struct{}{}:
		default:
		}
	}
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateFailed || state == webrtc.PeerConnectionStateClosed {
			fail()
		}
	})
	attach := func(dc *webrtc.DataChannel) {
		if dc.Label() != label || !dc.Ordered() || dc.MaxRetransmits() != nil || dc.MaxPacketLifeTime() != nil {
			fail()
			return
		}
		dc.OnOpen(func() {
			stream, err := dc.Detach()
			if err != nil {
				fail()
				return
			}
			select {
			case ready <- stream:
			default:
				fail()
			}
		})
	}
	input := bufio.NewReaderSize(os.Stdin, 64*1024)
	receive := func(want webrtc.SDPType) error {
		line, err := input.ReadSlice('\n')
		if err != nil {
			return err
		}
		var remote webrtc.SessionDescription
		if json.Unmarshal(line, &remote) != nil || remote.Type != want {
			return errors.New("invalid description")
		}
		return pc.SetRemoteDescription(remote)
	}
	var local webrtc.SessionDescription
	if caller {
		dc, err := pc.CreateDataChannel(label, nil)
		if err != nil {
			return err
		}
		attach(dc)
		local, err = pc.CreateOffer(nil)
		if err != nil {
			return err
		}
	} else {
		pc.OnDataChannel(attach)
		if err := receive(webrtc.SDPTypeOffer); err != nil {
			return err
		}
		local, err = pc.CreateAnswer(nil)
		if err != nil {
			return err
		}
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(local); err != nil {
		return err
	}
	<-gathered
	if err := json.NewEncoder(os.Stdout).Encode(pc.LocalDescription()); err != nil {
		return err
	}
	if caller {
		if err := receive(webrtc.SDPTypeAnswer); err != nil {
			return err
		}
	}
	select {
	case <-failed:
		return io.ErrUnexpectedEOF
	case stream := <-ready:
		deadline.Stop()
		if _, err := io.WriteString(os.Stdout, "OPEN\n"); err != nil {
			return err
		}
		return bridge(input, os.Stdout, stream, failed)
	}
}

// Each nonempty message is a stream fragment. An empty ordered message
// ends the stream after all previous bytes and is echoed before teardown.
func bridge(input io.Reader, output io.Writer, stream datachannel.ReadWriteCloser, failed <-chan struct{}) error {
	sent, received := make(chan error, 1), make(chan error, 1)
	go func() {
		buf := make([]byte, 16*1024)
		for {
			n, err := input.Read(buf)
			if n > 0 {
				if _, e := stream.Write(buf[:n]); e != nil {
					sent <- e
					return
				}
			}
			if err != nil {
				if err == io.EOF {
					_, err = stream.Write(nil)
				}
				sent <- err
				return
			}
		}
	}()
	go func() {
		buf := make([]byte, 16*1024)
		for {
			n, err := stream.Read(buf)
			if err != nil || n == 0 {
				received <- err
				return
			}
			if _, err := output.Write(buf[:n]); err != nil {
				received <- err
				return
			}
		}
	}()
	select {
	case <-failed:
		return io.ErrUnexpectedEOF
	case err := <-received:
		if err == nil {
			_, _ = stream.Write(nil)
		}
		return err
	case err := <-sent:
		if err != nil {
			return err
		}
		select {
		case err := <-received:
			return err
		case <-failed:
			return io.ErrUnexpectedEOF
		case <-time.After(3 * time.Second):
			return io.ErrUnexpectedEOF
		}
	}
}
