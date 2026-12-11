import 'package:material_ui/material_ui.dart';

import '../../../../domain/models/now_playing.dart';
import '../../../core/theme/sonic_machine_theme.dart';
import '../../../core/widgets/sonic_plate.dart';
import '../../../core/widgets/sonic_visualizer.dart';
import '../../../core/widgets/station_thumbnail.dart';
import '../view_models/player_view_model.dart';

/// Persistent bottom floating player dock with hard offset shadow & cyan power bar.
class FloatingPlayerBar extends StatelessWidget {
  const FloatingPlayerBar({
    super.key,
    required this.playerViewModel,
    required this.onExpand,
  });

  final PlayerViewModel playerViewModel;
  final VoidCallback onExpand;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: playerViewModel,
      builder: (context, _) {
        final snap = playerViewModel.snapshot;
        final station = snap.station;
        if (station == null) return const SizedBox.shrink();

        final primaryLine = snap.metadata?.displaySong ?? station.name;
        final secondaryLine = _secondarySubtitle(snap);

        return Padding(
          padding: const EdgeInsets.fromLTRB(12, 0, 12, 10),
          child: SonicPlate(
            backgroundColor: SonicColors.ink,
            borderColor: SonicColors.ink,
            shadowColor: snap.isPlaying
                ? SonicColors.voltageCyan
                : SonicColors.signalRed,
            shadowOffset: const Offset(4, 4),
            onTap: onExpand,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                // 6px thick progress / signal carrier bar per DESIGN.md
                SizedBox(
                  height: 6,
                  child: snap.isBusy
                      ? const LinearProgressIndicator(
                          color: SonicColors.voltageCyan,
                          backgroundColor: SonicColors.thumbnailDark,
                        )
                      : Container(
                          color: snap.isPlaying
                              ? SonicColors.voltageCyan
                              : (snap.phase == PlayerPhase.failed
                                  ? SonicColors.signalRed
                                  : SonicColors.seamOutline),
                        ),
                ),
                Stack(
                  children: [
                    if (snap.isPlaying || snap.isBusy)
                      Positioned.fill(
                        child: IgnorePointer(
                          child: Padding(
                            padding: const EdgeInsets.fromLTRB(4, 4, 4, 2),
                            child: SonicVisualizer(
                              isPlaying: snap.isPlaying,
                              isBuffering: snap.isBusy,
                              columns: 24,
                              rows: 8,
                              height: 58,
                              subtleBackground: true,
                            ),
                          ),
                        ),
                      ),
                    Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 10,
                        vertical: 9,
                      ),
                      child: Row(
                        children: [
                          StationThumbnail(
                            url: station.thumbnail,
                            size: snap.hasQueue ? 40 : 44,
                            borderWidth: 2,
                            highlight: snap.isPlaying,
                          ),
                          SizedBox(width: snap.hasQueue ? 8 : 10),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Text(
                                  primaryLine,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: Theme.of(context)
                                      .textTheme
                                      .titleMedium
                                      ?.copyWith(
                                        color: SonicColors.foundation,
                                        fontSize: 14,
                                      ),
                                ),
                                const SizedBox(height: 2),
                                Text(
                                  secondaryLine,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: SonicMachineTheme.labelTech(
                                    fontSize: 10,
                                    color: snap.phase == PlayerPhase.failed
                                        ? SonicColors.signalRed
                                        : SonicColors.voltageCyan,
                                    letterSpacing: 0.9,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          const SizedBox(width: 6),
                          if (snap.hasQueue) ...[
                            _DockControlButton(
                              icon: Icons.skip_previous,
                              tooltip: 'Previous station',
                              size: 32,
                              iconSize: 19,
                              backgroundColor: SonicColors.thumbnailDark,
                              foregroundColor: SonicColors.foundation,
                              onTap: playerViewModel.skipToPrevious,
                            ),
                            const SizedBox(width: 4),
                          ],
                          _DockControlButton(
                            icon: snap.isPlaying
                                ? Icons.pause
                                : (snap.phase == PlayerPhase.failed
                                    ? Icons.refresh
                                    : Icons.play_arrow),
                            tooltip: snap.isPlaying ? 'Pause' : 'Play',
                            size: snap.hasQueue ? 36 : 38,
                            iconSize: snap.hasQueue ? 21 : 22,
                            backgroundColor: snap.isPlaying
                                ? SonicColors.voltageCyan
                                : SonicColors.signalRed,
                            foregroundColor: snap.isPlaying
                                ? SonicColors.ink
                                : SonicColors.onSignal,
                            loading: snap.isBusy,
                            onTap: () {
                              if (snap.isPlaying || snap.isBusy) {
                                playerViewModel.pause();
                              } else if (snap.phase == PlayerPhase.failed) {
                                playerViewModel.retry();
                              } else {
                                playerViewModel.resume();
                              }
                            },
                          ),
                          if (snap.hasQueue) ...[
                            const SizedBox(width: 4),
                            _DockControlButton(
                              icon: Icons.skip_next,
                              tooltip: 'Next station',
                              size: 32,
                              iconSize: 19,
                              backgroundColor: SonicColors.thumbnailDark,
                              foregroundColor: SonicColors.foundation,
                              onTap: playerViewModel.skipToNext,
                            ),
                          ],
                          SizedBox(width: snap.hasQueue ? 4 : 6),
                          _DockControlButton(
                            icon: Icons.stop,
                            tooltip: 'Stop',
                            size: snap.hasQueue ? 32 : 38,
                            iconSize: snap.hasQueue ? 18 : 22,
                            backgroundColor: SonicColors.thumbnailDark,
                            foregroundColor: SonicColors.foundation,
                            onTap: playerViewModel.stop,
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  String _secondarySubtitle(PlayerSnapshot snap) {
    if (snap.phase == PlayerPhase.failed) {
      return snap.errorMessage ?? 'SIGNAL LOST — TAP RETRY';
    }
    if (snap.phase == PlayerPhase.reconnecting) {
      return 'SWITCHING STREAM MIRROR...';
    }
    if (snap.isBusy) {
      return 'LOCKING FREQUENCY...';
    }
    final pos = snap.queuePositionLabel;
    final prefix = pos != null ? '$pos • ' : '';
    final artist = snap.metadata?.displayArtist;
    if (artist != null) {
      return '$prefix$artist • ${snap.station!.name}'.toUpperCase();
    }
    final badge = snap.activeStream?.formatBadge ?? 'LIVE';
    return '$prefix${snap.station!.name} • $badge'.toUpperCase();
  }
}

class _DockControlButton extends StatelessWidget {
  const _DockControlButton({
    required this.icon,
    required this.backgroundColor,
    required this.foregroundColor,
    required this.onTap,
    this.tooltip,
    this.size = 38,
    this.iconSize = 22,
    this.loading = false,
  });

  final IconData icon;
  final Color backgroundColor;
  final Color foregroundColor;
  final VoidCallback onTap;
  final String? tooltip;
  final double size;
  final double iconSize;
  final bool loading;

  @override
  Widget build(BuildContext context) {
    final child = GestureDetector(
      onTap: onTap,
      child: Container(
        width: size,
        height: size,
        decoration: BoxDecoration(
          color: backgroundColor,
          border: Border.all(color: SonicColors.foundation, width: 1.5),
        ),
        alignment: Alignment.center,
        child: loading
            ? SizedBox(
                width: 15,
                height: 15,
                child: CircularProgressIndicator(
                  strokeWidth: 2,
                  color: foregroundColor,
                ),
              )
            : Icon(icon, color: foregroundColor, size: iconSize),
      ),
    );
    if (tooltip == null) return child;
    return Tooltip(message: tooltip!, child: child);
  }
}
