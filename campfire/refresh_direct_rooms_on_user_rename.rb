# Campfire support widget companion patch for Campfire.
#
# Copy into Campfire's config/initializers/ and restart Campfire:
#   docker cp campfire/refresh_direct_rooms_on_user_rename.rb <container>:/rails/config/initializers/
#   docker restart <container>
#
# Campfire caches each sidebar Ping row with `<% cache membership do %>` and
# only broadcasts a replacement when a direct room is created or a shared
# room's involvement changes. Renaming a user (the support widget renames its
# visitor bot when a visitor enters or changes their name) therefore leaves the
# Ping list showing the old name. Touch the direct-room memberships and replace
# their sidebar rows so both the fragment cache and open sidebars update.
Rails.application.config.to_prepare do
  unless User.private_method_defined?(:refresh_direct_room_sidebars)
    User.class_eval do
      after_update_commit :refresh_direct_room_sidebars, if: :saved_change_to_name?

      private
        def refresh_direct_room_sidebars
          room_ids = memberships.joins(:room).merge(Room.directs).select(:room_id)
          Room.where(id: room_ids).find_each do |room|
            room.memberships.includes(:user).find_each do |membership|
              membership.touch
              membership.broadcast_replace_to membership.user, :rooms,
                target: [ room, :list ],
                partial: "users/sidebars/rooms/direct",
                locals: { membership: membership }
            end
          end
        end
    end
  end
end
