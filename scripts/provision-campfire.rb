# Provision a Campfire bot and a direct room for the support widget.
#
# Run inside the Campfire app so Rails and the app models are available:
#
#   docker exec -i -e WEBHOOK_URL="http://campfire-support-widget:4321/webhook" \
#     <campfire-container> bin/rails runner - < scripts/provision-campfire.rb
#
# Environment:
#   WEBHOOK_URL   required, URL Campfire POSTs agent replies to
#   BOT_NAME      optional, defaults to "Website Visitor"
#   AGENT_EMAIL   optional, agent to open the direct room with; defaults to the
#                 first administrator
#
# The script is idempotent and prints CAMPFIRE_ROOM_ID / CAMPFIRE_BOT_KEY for
# the bridge's .env. Direct rooms deliver bot webhooks for every message; open
# rooms only deliver them when the bot is @mentioned.

webhook_url = ENV["WEBHOOK_URL"].to_s.strip
abort "Set WEBHOOK_URL to the bridge's /webhook endpoint" if webhook_url.empty?

bot_name = ENV.fetch("BOT_NAME", "Website Visitor")
admin =
  if ENV["AGENT_EMAIL"].to_s.strip.empty?
    User.where(role: :administrator).order(:id).first
  else
    User.find_by(email_address: ENV["AGENT_EMAIL"].strip)
  end
abort "No administrator found; set AGENT_EMAIL to an existing user" unless admin

Current.user = admin

bot = User.active_bots.find_by(name: bot_name) || User.create_bot!(name: bot_name, webhook_url: webhook_url)
bot.update_bot!(webhook_url: webhook_url) unless bot.webhook_url == webhook_url
room = Rooms::Direct.find_or_create_for(User.where(id: [ admin.id, bot.id ].uniq))

puts "CAMPFIRE_ROOM_ID=#{room.id}"
puts "CAMPFIRE_BOT_KEY=#{bot.bot_key}"
puts "Room: ##{room.id} direct with #{admin.name} (#{admin.email_address}) and bot #{bot.name}"
