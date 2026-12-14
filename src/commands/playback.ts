import { BaseCommand } from './base.js';
import type { CommandContext } from '../types/index.js';
import config from '../config.js';

export default class PlaybackCommand extends BaseCommand {
    name = 'pause';
    aliases = ['resume', 'restart', 'forward', 'rewind', 'seek', 'tracks', 'audio', 'subtitles'];
    description = 'Control playback, seek, and select audio or subtitle tracks.';
    usage = ['pause', 'resume', 'restart', 'forward 2m', 'rewind 30s', 'seek 24:10', 'tracks', 'audio [N]', 'subtitles N|off'].join(' · ' + config.prefix);

    async execute({ commandName, args, message, streamingService }: CommandContext) {
        if (message.guild?.id !== config.guildId || message.channel.id !== config.cmdChannelId) return;
        const response: string = streamingService.controlPlayback(commandName, args);
        // Track lists can exceed Discord's message limit.
        for (let start = 0; start < response.length; start += 1900)
            await message.reply({ content: response.slice(start, start + 1900), allowedMentions: { parse: [], repliedUser: false } });
    }
}
